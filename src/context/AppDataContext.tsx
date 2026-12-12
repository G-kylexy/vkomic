import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { AppState, InteractionManager, Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";
import ReactNativeBlobUtil from "react-native-blob-util";

import { expandNodesStructure, fetchTopicCovers, fetchTopicStats, fetchNodeContent, fetchRootIndex, fetchFolderTreeUpToDepth, getDocumentDownloadUrl } from "../services/vk-service";
import * as FolderService from "../services/FolderService";
import * as NativeNotification from "../services/NativeNotification";
import { nativeDownload } from "../services/NativeDownload";
import { createFreshDocUrl } from "../services/freshDocUrl";
import { setupNotifications } from "../services/NotificationService";
import { getT } from "../i18n";
import { describeVkError } from "../services/vk-errors";
import { DownloadItem, VkNode } from "../types";
import { useVk } from "./VkContext";

type AppDataContextType = {
  syncedData: VkNode[] | null;
  navPath: VkNode[];
  isSyncing: boolean;
  isLoadingNode: boolean;
  error: string | null;
  searchQuery: string;
  setSearchQuery: (value: string) => void;
  hasFullSynced: boolean;
  currentNodes: VkNode[];
  currentFolder: VkNode | null;
  syncRoot: () => Promise<void>;
  syncAll: () => Promise<void>;
  resetLibrary: () => Promise<void>;
  openNode: (node: VkNode) => Promise<void>;
  goHome: () => void;
  goUp: (index?: number) => void;
  refreshCurrent: () => Promise<void>;
  clearCache: () => Promise<void>;
  getDownloadDirUri: () => string | null;
  loadMissingSeriesFiles: (
    onProgress: (done: number, total: number) => void,
    isCancelled: () => boolean,
  ) => Promise<VkNode[] | null>;
  deleteLocalFile: (uri: string) => Promise<void>;
  globalSearchNodes: VkNode[];
  readingFile: { uri: string; title: string; isConverted?: boolean } | null;
  setReadingFile: (file: { uri: string; title: string; isConverted?: boolean } | null) => void;
};

type DownloadActions = {
  addDownload: (node: VkNode) => Promise<void>;
  pauseDownload: (id: string) => Promise<void>;
  resumeDownload: (id: string) => Promise<void>;
  cancelDownload: (id: string, silent?: boolean) => Promise<void>;
  removeDownload: (id: string) => Promise<void>;
  retryDownload: (id: string) => Promise<void>;
  clearDownloads: () => Promise<void>;
  downloadAll: (nodes: VkNode[]) => Promise<void>;
  cancelAll: () => Promise<void>;
};

// Downloads live in their own context: progress ticks every 400 ms would
// otherwise re-render every screen, hidden tabs included.
type DownloadsContextType = DownloadActions & { downloads: DownloadItem[] };

const AppDataContext = createContext<AppDataContextType | null>(null);
const DownloadsContext = createContext<DownloadsContextType | null>(null);

// Progress ticks would rewrite the saved list several times a second.
const DOWNLOADS_SAVE_INTERVAL_MS = 5000;
// Backstop for saving the catalog when the app stays in the foreground.
const SYNCED_DATA_IDLE_SAVE_MS = 30000;


const isSafUri = (uri: string) => uri?.startsWith("content://");

const formatBytes = (bytes: number, decimals = 2) => {
  if (!+bytes) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
};

const truncate = (str: string, n: number) => {
  return (str.length > n) ? str.slice(0, n - 1) + '...' : str;
};

// Relire tout le catalogue coûte des centaines de lectures à VK, qui bloque les
// comptes et les applications trop gourmands : le rafraîchissement de fond n'a lieu
// que si la dernière synchronisation complète date de plus de 6 heures.
const BACKGROUND_REFRESH_MIN_GAP_MS = 6 * 60 * 60 * 1000;
// Après un échec (hors ligne, VK qui limite) : pas de nouvel essai avant ce délai.
const BACKGROUND_REFRESH_RETRY_MS = 30 * 60 * 1000;
// Export de la liste : pause entre deux groupes de séries lus sur VK.
const SERIES_CHUNK_PAUSE_MS = 1000;

const STORAGE_KEYS = {
  syncedData: "vk_synced_data_mobile",
  downloads: "vk_downloads_mobile",
  hasFullSynced: "vk_full_synced_mobile",
  lastFullSync: "vk_last_full_sync_mobile",
};

const DOWNLOAD_DIR_NAME = "vkomic-downloads";

// Cache des jaquettes et stats VK par série (id du nœud).
const TOPIC_META_KEY = "vk_topic_meta_v1";
const STATS_TTL_MS = 6 * 60 * 60 * 1000;
const COVER_TTL_MS = 7 * 24 * 60 * 60 * 1000;
type TopicMeta = {
  coverUrl?: string;
  coverAt?: number;
  likes?: number;
  messages?: number;
  updated?: number;
  statsAt?: number;
};
const VK_DOWNLOAD_HEADERS = {
  "User-Agent": "Vkomic/1.4.2 (+https://github.com/G-kylexy/vkomic)",
  Accept: "*/*",
  "Accept-Encoding": "identity",
};

const getResponseHeader = (headers: Record<string, string> | undefined, name: string) => {
  if (!headers) return "";
  const matchingKey = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
  return matchingKey ? headers[matchingKey] : "";
};

const looksLikeHtmlText = (value: string) => {
  const sample = value.replace(/^\uFEFF/, "").trimStart().toLowerCase();
  return sample.startsWith("<!doctype html") ||
    sample.startsWith("<html") ||
    sample.startsWith("<head") ||
    sample.startsWith("<body");
};

const validateIosDownload = async (result: any, item: DownloadItem) => {
  const status = Number(result?.status ?? 0);
  const contentType = String(
    result?.mimeType || getResponseHeader(result?.headers, "content-type") || ""
  ).toLowerCase();
  const contentRange = getResponseHeader(result?.headers, "content-range");
  const rangeTotal = contentRange.match(/\/(\d+)\s*$/)?.[1];
  const contentLength = Number(getResponseHeader(result?.headers, "content-length"));

  const removeInvalidFile = async () => {
    if (result?.uri) {
      await FileSystem.deleteAsync(result.uri, { idempotent: true }).catch(() => undefined);
    }
  };

  if (status < 200 || status >= 300) {
    await removeInvalidFile();
    throw new Error(`HTTP Error: ${status || "unknown"}`);
  }
  if (contentType.includes("text/html") || contentType.includes("application/xhtml")) {
    await removeInvalidFile();
    throw new Error("VK returned an HTML page instead of the requested file");
  }

  const info = await FileSystem.getInfoAsync(result.uri);
  if (!info.exists || info.isDirectory || !info.size) {
    await removeInvalidFile();
    throw new Error("The downloaded file is empty");
  }
  const expectedBytes = item.totalBytes || Number(rangeTotal) ||
    (status === 200 && Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0);
  if (expectedBytes > 0 && info.size !== expectedBytes) {
    await removeInvalidFile();
    throw new Error(`Incomplete download: received ${info.size} of ${expectedBytes} bytes`);
  }

  try {
    const prefix = await FileSystem.readAsStringAsync(result.uri, {
      encoding: FileSystem.EncodingType.UTF8,
      position: 0,
      length: 512,
    });
    if (looksLikeHtmlText(prefix)) {
      await removeInvalidFile();
      throw new Error("VK returned an HTML page instead of the requested file");
    }
  } catch (error) {
    // Binary files may not decode as UTF-8. Only propagate our explicit HTML error.
    if (error instanceof Error && error.message.includes("HTML page")) throw error;
  }
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// VK's file storage answers some files with an instant 5xx "temporarily
// unavailable" page for days, and deleted files with its "Fichier non disponible
// ou supprimé" HTML page. Links are renewed before each download, so a 403/404 is
// a refusal too, not an old link.
const downloadFailureReason = (error: unknown): DownloadItem["errorReason"] => {
  if (!(error instanceof Error)) return undefined;
  const message = error.message;
  const status = Number(message.match(/HTTP Error: (\d{3})\b/)?.[1]);
  if (status >= 500) return "vkUnavailable";
  if (status === 403 || status === 404 || status === 410) return "vkRefused";
  if (status === 429 || status === 418) return "vkRateLimited";
  if (message.includes("HTML page instead of the requested file")) return "vkDeleted";
  if (/ENOSPC|No space left|EACCES|Permission denied|SAF document/i.test(message)) return "fsError";
  if (/timeout|timed out|connect|resolve host|unexpected end of stream|reset|network|SSL/i.test(message)) return "networkError";
  return undefined;
};

// Asking again two seconds later only helps when the connection dropped.
const isRetryUseful = (reason: DownloadItem["errorReason"]) => !reason || reason === "networkError";

const freshDocUrl = createFreshDocUrl(fetchNodeContent);

// Anyone can post on the VK board: never save files that install or run when opened.
const BLOCKED_EXTENSIONS = new Set([
  "aab", "apk", "apks", "app", "bat", "cmd", "dmg", "exe", "hta", "ipa", "jar", "js", "lnk",
  "msi", "scr", "sh", "vbs", "xapk",
]);

const isBlockedFileType = (node: { extension?: string; title: string }) => {
  const extension = node.extension?.replace(/^\./, "").toLowerCase() ||
    node.title.match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase();
  return !!extension && BLOCKED_EXTENSIONS.has(extension);
};

const safeFilename = (value: string) =>
  value
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);

const ensureDir = async (uri: string) => {
  try {
    if (!uri) return;

    // IF SAF URI (content://), we don't use mkdir (it's handled by SAF-X / FolderService)
    if (uri.startsWith("content://")) {
      return;
    }

    if (Platform.OS === "android") {
      // Android public folder path (raw path, not URI)
      const exists = await ReactNativeBlobUtil.fs.exists(uri);
      if (exists) return;
      await ReactNativeBlobUtil.fs.mkdir(uri);
    } else {
      // iOS or file:// URIs
      const info = await FileSystem.getInfoAsync(uri);
      if (info.exists && info.isDirectory) return;
      await FileSystem.makeDirectoryAsync(uri, { intermediates: true });
    }
  } catch (err) {
    // console.log("ensureDir failed:", err);
  }
};

const normalizeText = (value: string) => {
  const raw = value || "";
  let normalized = raw;
  try {
    normalized = normalized.normalize("NFD");
  } catch {
    // Some JS engines may not support unicode normalization; keep raw string.
  }
  return normalized
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[_\-\.]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
};

const mergeTrees = (fresh: VkNode[], existing: VkNode[]): VkNode[] => {
  const existingMap = new Map((existing || []).map(n => [n.id, n]));
  const freshIds = new Set((fresh || []).map(f => f.id));

  const result = [...(fresh || [])];
  if (existing) {
    for (const ex of existing) {
      if (!freshIds.has(ex.id)) {
        result.push(ex);
      }
    }
  }

  return result.map(node => {
    const prev = existingMap.get(node.id);
    if (!prev) return node;

    return {
      ...prev,
      ...node,
      children: mergeTrees(node.children || [], prev.children || [])
    };
  });
};

const clearSpeed = (speedRef: React.RefObject<Map<string, { bytes: number; at: number }>>, id: string) => {
  speedRef.current?.delete(id);
};

const resolvePath = (nodes: VkNode[] | null, targetId: string, currentPath: VkNode[] = []): VkNode[] | null => {
  if (!nodes) return null;
  for (const n of nodes) {
    if (n.id === targetId) return [...currentPath, n];
    if (n.children) {
      const found = resolvePath(n.children, targetId, [...currentPath, n]);
      if (found) return found;
    }
  }
  return null;
};

// Single source of truth for temp file path - used by both processDownload and resumeDownload
const getTempFilePath = (id: string, extension?: string): string => {
  const ext = extension ? `.${extension}` : '';
  // DocumentDir is stable (won't be auto-deleted by OS like CacheDir)
  return `${ReactNativeBlobUtil.fs.dirs.DocumentDir}/${id}${ext}.part`;
};

export const AppDataProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const { token, groupId, topicId, language, setStatus, autoSync, isReady, downloadPath, status } = useVk();


  // Vérifier si le token est invalide (error_code 5)
  const isTokenInvalid = status.errorCode === 5;
  const t = useMemo(() => getT(language), [language]);

  const [syncedData, setSyncedData] = useState<VkNode[] | null>(null);
  const [navPath, setNavPath] = useState<VkNode[]>([]);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isLoadingNode, setIsLoadingNode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [hasFullSynced, setHasFullSynced] = useState(false);
  // Le catalogue enregistré est relu : le rafraîchissement de fond peut s'y fusionner.
  const [isHydrated, setIsHydrated] = useState(false);

  const [downloads, setDownloads] = useState<DownloadItem[]>([]);
  const [readingFile, setReadingFile] = useState<{ uri: string; title: string; isConverted?: boolean } | null>(null);

  const resumablesRef = useRef(new Map<string, FileSystem.DownloadResumable>());
  const speedRef = useRef(new Map<string, { bytes: number; at: number }>());
  const prefetchRef = useRef(false);
  const startingRef = useRef(new Set<string>()); // Track downloads being started to prevent duplicates
  // Batched progress updates to avoid race conditions with multiple concurrent downloads
  const pendingProgressRef = useRef(new Map<string, Partial<DownloadItem>>());
  const retryCountRef = useRef(new Map<string, number>());
  // Latest start of each download: a pause or cancel while VK is asked for the
  // link ends it, so the file does not start anyway afterwards.
  const startAttemptRef = useRef(new Map<string, object>());
  const lastSavedSyncedDataRef = useRef<VkNode[] | null>(null);
  const lastNotifRef = useRef(new Map<string, number>()); // Throttle notifications to 1s
  const MAX_AUTO_RETRIES = 3;
  const RETRY_DELAY_MS = 2000; // 2 seconds between retries
  const MAX_CONCURRENT_DOWNLOADS = 3;

  // Track foreground service state for background downloads
  const foregroundServiceActiveRef = useRef(false);
  const foregroundServiceProgressRef = useRef({ count: 0, title: '', progress: 0 });

  // Process queue effect: Watch downloads state and start pending items if slots available
  useEffect(() => {
    // Count active downloads (downloading)
    const activeCount = downloads.filter(d => d.status === "downloading").length;
    const pendingCount = downloads.filter(d => d.status === "pending").length;
    const totalActive = activeCount + pendingCount;

    // Manage foreground service for background downloads
    if (totalActive > 0 && !foregroundServiceActiveRef.current) {
      // Start foreground service when downloads begin
      foregroundServiceActiveRef.current = true;
      NativeNotification.startForegroundService();
      console.log('[ForegroundService] Started for background downloads');
    } else if (totalActive === 0 && foregroundServiceActiveRef.current) {
      // Stop foreground service when all downloads complete
      foregroundServiceActiveRef.current = false;
      NativeNotification.stopForegroundService();
      console.log('[ForegroundService] Stopped - all downloads complete');
    }

    // Update foreground service notification with current progress
    if (foregroundServiceActiveRef.current && totalActive > 0) {
      const firstDownloading = downloads.find(d => d.status === "downloading");
      const progress = firstDownloading?.progress || 0;
      const title = firstDownloading?.title || `${totalActive} fichier(s)`;

      // Only update if changed significantly (avoid spam)
      const lastUpdate = foregroundServiceProgressRef.current;
      if (lastUpdate.count !== totalActive || lastUpdate.title !== title || Math.abs(lastUpdate.progress - progress) >= 5) {
        foregroundServiceProgressRef.current = { count: totalActive, title, progress };
        NativeNotification.updateForegroundService(totalActive, title, progress);
      }
    }

    if (activeCount < MAX_CONCURRENT_DOWNLOADS) {
      // Find pending downloads
      const pendingItems = downloads.filter(d => d.status === "pending");

      // Start as many as possible to fill slots
      const slotsAvailable = MAX_CONCURRENT_DOWNLOADS - activeCount;
      const toStart = pendingItems.slice(0, slotsAvailable);

      toStart.forEach(item => {
        // We use a small timeout to avoid batched state update conflicts
        // But since startDownload is async and checks startingRef, it should be safe
        void processDownload(item);
      });
    }
  }, [downloads]);

  const getDownloadDirUri = () => {
    if (downloadPath && downloadPath.startsWith("content://")) {
      return FolderService.ensureFolderUri(downloadPath);
    }

    // On Android, use public Downloads folder via react-native-blob-util
    // On iOS, use private document directory
    if (Platform.OS === "android") {
      const base = ReactNativeBlobUtil.fs.dirs.DownloadDir;
      const subFolder = safeFilename(downloadPath || "VKomic");
      return `${base}/${subFolder}`;
    } else {
      const base = FileSystem.documentDirectory;
      if (!base) return null;
      const userSub = (downloadPath || DOWNLOAD_DIR_NAME)
        .replace(/\\/g, "/")
        .split("/")
        .filter(Boolean)
        .map(safeFilename)
        .join("/");
      return `${base}${userSub}/`;
    }
  };

  // Check if download path is a SAF content:// URI
  const isSafUri = (uri: string | null) => uri?.startsWith("content://") ?? false;

  const upsertDownload = (id: string, patch: Partial<DownloadItem>) => {
    let updatedList: DownloadItem[] = [];
    setDownloads((prev: DownloadItem[]) => {
      const idx = prev.findIndex((d) => d.id === id);
      if (idx === -1) return prev;
      const next = [...prev];
      next[idx] = { ...next[idx], ...patch };
      updatedList = next;
      return next;
    });
    return updatedList;
  };

  const saveDownloadsToStorage = (list: DownloadItem[]) => {
    if (list.length > 0) {
      AsyncStorage.setItem(STORAGE_KEYS.downloads, JSON.stringify(list)).catch(() => { });
    }
  };

  // Queue progress update to be applied in batch (avoids race conditions)
  const queueProgressUpdate = (id: string, patch: Partial<DownloadItem>) => {
    const existing = pendingProgressRef.current.get(id) || {};
    // Merge with existing pending update, keeping latest values
    pendingProgressRef.current.set(id, { ...existing, ...patch });
  };

  // Flush all pending progress updates in a single state update
  const flushProgressUpdates = () => {
    if (pendingProgressRef.current.size === 0) return;
    const pending = new Map(pendingProgressRef.current);
    pendingProgressRef.current.clear();

    setDownloads((prev: DownloadItem[]) => {
      let changed = false;
      const next = prev.map((d) => {
        const patch = pending.get(d.id);
        if (!patch) return d;
        // Only apply if download is still active
        if (d.status !== "downloading") return d;
        changed = true;
        return { ...d, ...patch };
      });
      return changed ? next : prev;
    });
  };

  // Periodically flush progress updates (every 400ms)
  useEffect(() => {
    const interval = setInterval(flushProgressUpdates, 400);
    return () => clearInterval(interval);
  }, []);

  // Auto-retry failed download if under max retries
  const scheduleAutoRetry = (id: string, title: string) => {
    const currentRetries = retryCountRef.current.get(id) || 0;
    if (currentRetries < MAX_AUTO_RETRIES) {
      retryCountRef.current.set(id, currentRetries + 1);
      console.log(`Auto-retry ${currentRetries + 1}/${MAX_AUTO_RETRIES} for: ${title}`);
      // Reset to pending after delay, which will trigger the download useEffect
      setTimeout(() => {
        setDownloads((prev) => {
          const d = prev.find((x) => x.id === id);
          // Only retry if still in error state (user might have manually retried/canceled)
          if (d?.status !== "error") return prev;
          return prev.map((x) => (x.id === id ? { ...x, status: "pending" as const, progress: 0, speed: "" } : x));
        });
      }, RETRY_DELAY_MS);
      return true; // Will auto-retry
    }
    // Max retries reached, notify user
    NativeNotification.showErrorNotification(id, title);
    return false;
  };

  // Clear retry count on success or manual retry
  const clearRetryCount = (id: string) => {
    retryCountRef.current.delete(id);
  };

  const ensureDownloadsDir = async () => {
    const dir = getDownloadDirUri();
    if (!dir) return null;
    await ensureDir(dir);
    return dir;
  };

  // Les liens "nus" https://vk.com/doc{owner}_{id} (sans hash/dl) font renvoyer à VK
  // la page HTML du document (~quelques Ko) au lieu du fichier. On les résout via
  // docs.getById pour obtenir une URL signée valide (avec hash/dl).
  const resolveStoredUrl = async (item: DownloadItem): Promise<string> => {
    const vkDocumentMatch = item.url.match(
      /^https?:\/\/(?:[a-z0-9-]+\.)?vk\.(?:com|ru)\/doc(-?\d+)_(\d+)(?:[/?#].*)?$/i
    );
    const hasSignedParameters = /[?&](?:hash|dl)=[^&#]+/i.test(item.url);

    // Les URLs des pièces jointes VK sont déjà signées : on les utilise telles
    // quelles, même après un échec. Redemander une URL à docs.getById coûtait
    // une requête pour rien : le jeton VK ID n'a pas le droit "docs" (erreur 15).
    if (!vkDocumentMatch || hasSignedParameters) {
      return item.url;
    }

    const ownerId = item.vkOwnerId || vkDocumentMatch[1];
    const docId = item.vkDocId || vkDocumentMatch[2];
    if (ownerId && docId && token) {
      const resolved = await getDocumentDownloadUrl(token, ownerId, docId, item.vkAccessKey);
      if (resolved) {
        console.log(`[Download] Resolved document URL for ${item.title}`);
        return resolved;
      }
    }
    throw new Error("Impossible d'obtenir une URL de téléchargement directe depuis VK");
  };

  // `item.url` keeps the link of the catalog, which finds the download of a file.
  const resolveDownloadUrl = async (item: DownloadItem): Promise<string> => {
    const attempt = startAttemptRef.current.get(item.id);
    const fresh = isTokenInvalid ? null : await freshDocUrl(token, syncedDataRef.current, item);
    if (fresh) console.log(`[Download] Fresh VK link for ${item.title}`);
    const url = fresh ?? await resolveStoredUrl(item);
    if (!attempt || startAttemptRef.current.get(item.id) !== attempt) throw new Error("Download canceled");
    return url;
  };

  const completeIosDownload = async (item: DownloadItem, result: any) => {
    await validateIosDownload(result, item);
    pendingProgressRef.current.delete(item.id);
    const updated = upsertDownload(item.id, {
      status: "completed",
      progress: 100,
      speed: "",
      resumeData: null,
      path: result.uri,
    });
    saveDownloadsToStorage(updated);
    resumablesRef.current.delete(item.id);
    startingRef.current.delete(item.id);
    clearRetryCount(item.id);
    clearSpeed(speedRef, item.id);
    NativeNotification.cancelNotification(item.id);
    NativeNotification.showCompletedNotification(item.id, item.title);
  };

  const runAndroidDownload = async (item: DownloadItem) => {
    const rootDir = getDownloadDirUri();
    const isSaf = !!rootDir && isSafUri(rootDir);
    let dir = rootDir;

    // One folder per comic: "truc/<fichier>". A resumed download already has its
    // document URI, so the folder only matters for new files.
    const subFolder = item.subFolder ? safeFilename(item.subFolder).replace(/^[\s.]+|[\s.]+$/g, "") : "";
    if (subFolder && rootDir) {
      if (isSaf) {
        dir = await nativeDownload.ensureSafSubfolder(rootDir, subFolder);
      } else {
        dir = `${rootDir}/${subFolder}`;
        await ensureDir(dir);
      }
    }

    const downloadUrl = await resolveDownloadUrl(item);

    const normalizedExtension = item.extension?.replace(/^\./, "").toLowerCase() ||
      item.title.match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase() ||
      "pdf";
    const ext = `.${normalizedExtension}`;
    let fileName = safeFilename(item.title);
    if (!fileName.toLowerCase().endsWith(ext.toLowerCase())) {
      fileName = `${fileName}${ext}`;
    }
    const mimeTypes: Record<string, string> = {
      pdf: "application/pdf",
      cbz: "application/vnd.comicbook+zip",
      cbr: "application/vnd.comicbook-rar",
      zip: "application/zip",
    };
    const mimeType = mimeTypes[normalizedExtension] || "application/octet-stream";

    const commonCallbacks = {
      onProgress: (event: any) => {
        const pct = Math.max(0, Math.min(99, event.progress));
        const speed = event.speed > 0 ? `${formatBytes(event.speed)}/s` : "";
        const size = event.totalBytes > 0 ? formatBytes(event.totalBytes) : item.size;

        const patch: Partial<DownloadItem> = {
          progress: pct,
          speed,
          size,
          totalBytes: event.totalBytes > 0 ? event.totalBytes : item.totalBytes,
        };
        if (event.path) patch.path = event.path;
        queueProgressUpdate(item.id, patch);

        // Update foreground service notification with progress + speed (single notification)
        if (foregroundServiceActiveRef.current) {
          const now = Date.now();
          const lastNotif = lastNotifRef.current.get(item.id) || 0;
          if (now - lastNotif > 500) {
            const activeCount = downloads.filter(d => d.status === "downloading" || d.status === "pending").length;
            NativeNotification.updateForegroundService(activeCount, item.title, pct, speed);
            foregroundServiceProgressRef.current = { count: activeCount, title: item.title, progress: pct };
            lastNotifRef.current.set(item.id, now);
          }
        }
      },
      onError: (event: any) => {
        console.log(`[NativeDownload] Error: ${event.error}`);
        // reject is handled by the Promise wrapper
      }
    };

    return new Promise<void>(async (resolve, reject) => {
      const callbacks = {
        ...commonCallbacks,
        onComplete: async (event: any) => {
          console.log(`[NativeDownload] Completed: ${item.title}`);
          const finalPath = event.path || "";

          // Success update
          pendingProgressRef.current.delete(item.id);
          const updated = upsertDownload(item.id, {
            status: "completed",
            progress: 100,
            speed: "",
            resumeData: null,
            path: finalPath
          });
          saveDownloadsToStorage(updated);

          startingRef.current.delete(item.id);
          clearRetryCount(item.id);
          clearSpeed(speedRef, item.id);

          NativeNotification.cancelNotification(item.id);
          NativeNotification.showCompletedNotification(item.id, item.title);
          resolve();
        },
        onError: (event: any) => {
          commonCallbacks.onError(event);
          reject(new Error(event.error));
        }
      };

      try {
        if (isSaf && dir && nativeDownload.isAvailable()) {
          console.log(`[NativeDownload] Starting direct SAF download for ${item.title} -> ${dir}`);
          const existingSafUri = (item.path && item.path.startsWith("content://")) ? item.path : undefined;
          await nativeDownload.startDownloadToSaf(item.id, downloadUrl, dir, fileName, mimeType, callbacks, existingSafUri);
        } else {
          const tempPath = getTempFilePath(item.id, item.extension);
          console.log(`[NativeDownload] Starting local download for ${item.title} -> ${tempPath}`);

          // Local download needs manual finalization (copy to SAF) if needed
          const localCallbacks = {
            ...commonCallbacks,
            onComplete: async (_event: any) => {
              console.log(`[NativeDownload] Local download complete: ${item.title}, finalyzing...`);
              let finalPath = tempPath;

              if (dir && isSaf) {
                queueProgressUpdate(item.id, { progress: 99, speed: "Finalisation..." });
                try {
                  const finalUri = await nativeDownload.finalizeDownload(tempPath, dir, fileName, mimeType);
                  if (finalUri) finalPath = finalUri;
                } catch (e) {
                  console.warn("[NativeDownload] SAF finalization failed:", e);
                }
              } else if (dir) {
                queueProgressUpdate(item.id, { progress: 99, speed: "Finalisation..." });
                const fs = ReactNativeBlobUtil.fs;
                const target = `${dir}/${fileName}`;
                const copying = `${target}.copying`;
                try {
                  if (await fs.exists(copying)) await fs.unlink(copying);
                  await fs.cp(tempPath, copying);
                  const [src, dst] = await Promise.all([fs.stat(tempPath), fs.stat(copying)]);
                  if (Number(src.size) !== Number(dst.size)) {
                    throw new Error(`size mismatch ${src.size} != ${dst.size}`);
                  }
                  await fs.mv(copying, target);
                  await fs.unlink(tempPath).catch(() => {});
                  finalPath = target;
                } catch (e) {
                  await fs.unlink(copying).catch(() => {});
                  console.warn("[NativeDownload] Move to download folder failed:", e);
                }
              }

              // Success update
              pendingProgressRef.current.delete(item.id);
              const updated = upsertDownload(item.id, {
                status: "completed",
                progress: 100,
                speed: "",
                resumeData: null,
                path: finalPath
              });
              saveDownloadsToStorage(updated);

              startingRef.current.delete(item.id);
              clearRetryCount(item.id);
              clearSpeed(speedRef, item.id);
              NativeNotification.cancelNotification(item.id);
              NativeNotification.showCompletedNotification(item.id, item.title);
              resolve();
            },
            onError: (event: any) => {
              commonCallbacks.onError(event);
              reject(new Error(event.error));
            }
          };

          await nativeDownload.startDownload(item.id, downloadUrl, tempPath, localCallbacks);
        }
      } catch (err) {
        reject(err);
      }
    });
  };


  const processDownload = async (item: DownloadItem) => {
    // Prevent duplicate starts using ref (avoids stale closure issues)
    if (startingRef.current.has(item.id)) return;

    // Safety check: if somehow we are called but item is not pending/downloading/error
    // Actually, we force status to downloading here
    startingRef.current.add(item.id);
    startAttemptRef.current.set(item.id, {});

    const dir = await ensureDownloadsDir();
    if (!dir) {
      startingRef.current.delete(item.id);
      upsertDownload(item.id, { status: "error" });
      return;
    }

    const extension = item.extension?.toLowerCase() || "pdf";
    const dottedExt = `.${extension}`;
    let cleanName = safeFilename(item.title || item.id);

    let fileName = cleanName;
    if (!fileName.toLowerCase().endsWith(dottedExt)) {
      fileName = `${fileName}${dottedExt}`;
    }

    // Check if we're using SAF (content:// URI)
    const usingSaf = isSafUri(dir);

    // For SAF, we'll download to temp then copy
    // For regular paths, download directly
    // Android: Always use getTempFilePath for consistent pause/resume support
    const tempPath = Platform.OS === 'android'
      ? getTempFilePath(item.id, extension)
      : usingSaf
        ? `${ReactNativeBlobUtil.fs.dirs.CacheDir}/${item.id}${dottedExt}`
        : `${dir}/${fileName}`;

    upsertDownload(item.id, { status: "downloading", path: tempPath, resumeData: item.resumeData ?? null, errorReason: undefined });
    clearSpeed(speedRef, item.id);

    // Android: Use Shared Surgical Method (Surgical Stream)
    if (Platform.OS === "android") {
      try {
        await runAndroidDownload(item);
      } catch (err: any) {
        startingRef.current.delete(item.id);
        clearSpeed(speedRef, item.id);
        lastNotifRef.current.delete(item.id);

        const isCanceled = err?.message?.includes('canceled') || err?.message?.includes('Canceled');
        if (!isCanceled) {
          const reason = downloadFailureReason(err);
          // Auto-retries only restart downloads in the "error" state; left in
          // "downloading", the item stayed at 0% and kept its queue slot forever.
          upsertDownload(item.id, {
            status: "error",
            speed: "",
            errorReason: reason,
          });
          if (!isRetryUseful(reason) || !scheduleAutoRetry(item.id, item.title)) {
            NativeNotification.cancelNotification(item.id);
            NativeNotification.showErrorNotification(item.id, item.title);
          }
        }
      }
      return;
    }

    // iOS: Use expo-file-system DownloadResumable
    try {
      const downloadUrl = await resolveDownloadUrl(item);
      const resumable = FileSystem.createDownloadResumable(
        downloadUrl,
        tempPath,
        { headers: VK_DOWNLOAD_HEADERS },
        (progress: any) => {
          const total = progress.totalBytesExpectedToWrite || 0;
          const written = progress.totalBytesWritten || 0;
          const pct = total > 0 ? Math.round((written / total) * 100) : 0;
          const now = Date.now();
          const prev = speedRef.current.get(item.id);
          let speed = "";
          if (prev) {
            const dt = Math.max(1, now - prev.at);
            const db = Math.max(0, written - prev.bytes);
            const bps = (db * 1000) / dt;
            speed = `${formatBytes(bps)}/s`;
          }
          speedRef.current.set(item.id, { bytes: written, at: now });
          if (pct < 100) {
            queueProgressUpdate(item.id, {
              progress: pct,
              speed,
              size: total > 0 ? formatBytes(total) : item.size,
              totalBytes: total > 0 ? total : item.totalBytes,
            });
          }
        },
        item.resumeData ?? undefined,
      );

      resumablesRef.current.set(item.id, resumable);
      const result = await resumable.downloadAsync();

      if (result) {
        await completeIosDownload(item, result);
      }
    } catch (err: any) {
      console.warn("Download error:", err);
      resumablesRef.current.delete(item.id);
      startingRef.current.delete(item.id);
      clearSpeed(speedRef, item.id);
      const reason = downloadFailureReason(err);

      setDownloads((prev) => {
        const d = prev.find(x => x.id === item.id);
        if (d?.status === 'paused' || d?.status === 'canceled') return prev;
        const next = [...prev];
        const idx = next.findIndex(x => x.id === item.id);
        if (idx !== -1) {
          next[idx] = {
            ...next[idx],
            status: 'error',
            speed: "",
            errorReason: reason,
          };
        }
        return next;
      });

      const isManualPause = item.status === 'paused';
      if (!isManualPause && isRetryUseful(reason)) {
        scheduleAutoRetry(item.id, item.title);
      }
    }
  };

  const prefetchRootStructure = async (nodes: VkNode[]) => {
    if (!token || hasFullSynced || prefetchRef.current || isTokenInvalid) return;
    if (!nodes || nodes.length === 0) return;
    prefetchRef.current = true;
    try {
      const expanded = await expandNodesStructure(token, nodes);
      if (!expanded || expanded.length === 0) return;
      // Merge instead of replace to preserve existing children data
      setSyncedData((prev) => {
        if (!prev) return prev;
        return mergeTrees(expanded, prev);
      });
    } catch {
      // silent prefetch
    } finally {
      prefetchRef.current = false;
    }
  };

  // Date de la dernière lecture complète du catalogue, gardée d'une ouverture à l'autre.
  const lastFullSyncRef = useRef(0);
  const markFullSync = () => {
    lastFullSyncRef.current = Date.now();
    AsyncStorage.setItem(STORAGE_KEYS.lastFullSync, String(lastFullSyncRef.current)).catch(() => { });
  };

  const syncRoot = async () => {
    if (!token) { setError(t.browser.errorNoToken); return; }
    if (isTokenInvalid) { setError(t.browser.errorSessionExpired); return; }
    setIsSyncing(true);
    setError(null);
    try {
      const nodes = await fetchRootIndex(token, groupId, topicId);
      const merged = syncedData ? mergeTrees(nodes, syncedData) : nodes;
      setSyncedData(merged);
      setNavPath([]);
      setStatus((prev: any) => ({ ...prev, lastSync: Date.now() }));
      void InteractionManager.runAfterInteractions(() => prefetchRootStructure(merged));
    } catch (err) {
      setError(describeVkError(err, t, t.browser.errorSync));
    } finally {
      setIsSyncing(false);
    }
  };

  const syncAll = async () => {
    if (!token) { setError(t.browser.errorNoToken); return; }
    if (isTokenInvalid) { setError(t.browser.errorSessionExpired); return; }
    setIsSyncing(true);
    setError(null);
    try {
      const nodes = await fetchFolderTreeUpToDepth(token, groupId, topicId, 4);
      if (nodes && nodes.length > 0) {
        setHasFullSynced(true);
        setSyncedData(prev => prev ? mergeTrees(nodes, prev) : nodes);
        setNavPath([]);
        markFullSync();
        await AsyncStorage.setItem(STORAGE_KEYS.hasFullSynced, "true");
      }
    } catch (err) {
      setError(describeVkError(err, t, t.browser.errorSync));
    } finally {
      setIsSyncing(false);
    }
  };

  const refreshCurrent = async () => {
    if (!token) { setError(t.browser.errorNoToken); return; }
    if (isTokenInvalid) { setError(t.browser.errorSessionExpired); return; }
    setIsSyncing(true);
    setError(null);
    try {
      if (navPath.length === 0) {
        const nodes = await fetchRootIndex(token, groupId, topicId);
        const merged = syncedData ? mergeTrees(nodes, syncedData) : nodes;
        setSyncedData(merged);
        setStatus((prev: any) => ({ ...prev, lastSync: Date.now() }));
      } else {
        const node = navPath[navPath.length - 1];
        const loaded = await fetchNodeContent(token, node);
        if (syncedData) {
          const updateTree = (nodes: VkNode[]): VkNode[] => nodes.map(n => {
            if (n.id === loaded.id) return mergeTrees([loaded], [n])[0];
            if (n.children) return { ...n, children: updateTree(n.children) };
            return n;
          });
          setSyncedData(updateTree(syncedData));
        }
        setNavPath(prev => {
          const next = [...prev];
          next[next.length - 1] = loaded;
          return next;
        });
      }
    } catch (err) {
      setError(describeVkError(err, t, t.browser.errorSync));
    } finally {
      setIsSyncing(false);
    }
  };

  const openNode = async (node: VkNode) => {
    if (node.type === "file") return;
    if (!token) { setError(t.browser.errorNoToken); return; }
    if (isTokenInvalid) { setError(t.browser.errorSessionExpired); return; }
    setError(null);

    let initialNewPath: VkNode[] | null = null;
    const isSearching = searchQuery.trim().length > 0;

    // Clear search when opening a folder so we see its contents
    if (isSearching) {
      setSearchQuery("");
      initialNewPath = resolvePath(syncedData, node.id);
    } else {
      setSearchQuery("");
    }

    if (!node.isLoaded || node.structureOnly) {
      setIsLoadingNode(true);
      try {
        const loaded = await fetchNodeContent(token, node);
        let tree: VkNode[] | null = null;
        if (syncedData) {
          const updateTree = (nodes: VkNode[]): VkNode[] => nodes.map(n => {
            if (n.id === loaded.id) return mergeTrees([loaded], [n])[0];
            if (n.children) return { ...n, children: updateTree(n.children) };
            return n;
          });
          tree = updateTree(syncedData);
          setSyncedData(tree);
        }
        // Les dossiers parents du chemin sont des copies : on les reprend dans l'arbre
        // à jour, sinon en revenant en arrière la série n'aurait pas sa jaquette.
        const fresh = (n: VkNode) => (tree && resolvePath(tree, n.id)?.slice(-1)[0]) || n;

        if (initialNewPath) {
          setNavPath([...initialNewPath.slice(0, -1).map(fresh), loaded]);
        } else {
          setNavPath((prev) => [...prev.map(fresh), loaded]);
        }
      } catch (err) {
        setError(describeVkError(err, t, t.browser.errorLoad));
      } finally {
        setIsLoadingNode(false);
      }
      return;
    }

    if (initialNewPath) {
      setNavPath(initialNewPath);
    } else {
      setNavPath((prev) => [...prev, node]);
    }
  };

  useEffect(() => {
    let cancelled = false;
    const hydrate = async () => {
      try {
        const [treeRaw, downloadsRaw, fullSyncRaw, lastFullSyncRaw] = await Promise.all([
          AsyncStorage.getItem(STORAGE_KEYS.syncedData),
          AsyncStorage.getItem(STORAGE_KEYS.downloads),
          AsyncStorage.getItem(STORAGE_KEYS.hasFullSynced),
          AsyncStorage.getItem(STORAGE_KEYS.lastFullSync),
        ]);
        if (cancelled) return;
        lastFullSyncRef.current = Number(lastFullSyncRaw) || 0;
        if (treeRaw) {
          const tree: VkNode[] = JSON.parse(treeRaw);
          lastSavedSyncedDataRef.current = tree;
          setSyncedData(tree);
        }
        if (downloadsRaw) {
          const parsed: DownloadItem[] = JSON.parse(downloadsRaw);
          const normalized = await Promise.all(parsed.map(async (d) => {
            let status = d.status === "downloading" ? "pending" : d.status;

            // Safety check: if completed and has path, verify it exists (especially for SAF)
            // FIXED: Don't auto-revert to pending if check fails. SAF permissions might need time to warm up.
            // If file is truly missing, user will see error when trying to open it.
            /*
            if (status === "completed" && d.path) {
              const exists = await FolderService.fileExists(d.path);
              if (!exists) {
                console.log(`[Hydrate] File not found for ${d.title}, reverting to pending`);
                status = "pending";
              }
            }
            */

            return {
              ...d,
              status,
              progress: status === "completed" ? 100 : (Number.isFinite(d.progress) ? d.progress : 0),
              speed: "",
            };
          }));
          setDownloads(normalized as DownloadItem[]);
        }
        if (fullSyncRaw === "true") setHasFullSynced(true);
      } catch { }
      if (!cancelled) setIsHydrated(true);
    };
    void hydrate();
    void setupNotifications();

    // Auto-cleanup reader cache on startup (keep only currently open file? for now clean all as requested)
    const cleanupCache = async () => {
      try {
        const readerCache = `${FileSystem.cacheDirectory}reader-cache/`;
        const info = await FileSystem.getInfoAsync(readerCache);
        if (info.exists) {
          await FileSystem.deleteAsync(readerCache, { idempotent: true });
          // Re-create empty directory
          await FileSystem.makeDirectoryAsync(readerCache, { intermediates: true });
        }
      } catch (e) {
        // console.warn("Startup cache cleanup failed:", e);
      }
    };
    void cleanupCache();

    return () => { cancelled = true; };
  }, []);

  // Serializing the whole catalog blocks the JS thread for a moment. Saving it
  // after every opened folder made scrolling stutter, so it is saved when the
  // app leaves the foreground, or after a long idle period as a backstop.
  const syncedDataRef = useRef(syncedData);
  syncedDataRef.current = syncedData;
  const saveSyncedData = useCallback(() => {
    const data = syncedDataRef.current;
    if (!data || data === lastSavedSyncedDataRef.current) return;
    lastSavedSyncedDataRef.current = data;
    AsyncStorage.setItem(STORAGE_KEYS.syncedData, JSON.stringify(data)).catch(() => { });
  }, []);

  useEffect(() => {
    if (!syncedData || syncedData === lastSavedSyncedDataRef.current) return;
    const handle = setTimeout(saveSyncedData, SYNCED_DATA_IDLE_SAVE_MS);
    return () => clearTimeout(handle);
  }, [syncedData, saveSyncedData]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") saveSyncedData();
    });
    return () => subscription.remove();
  }, [saveSyncedData]);

  useEffect(() => {
    if (!isReady || !autoSync) return;
    if (!token || isSyncing || syncedData || isTokenInvalid) return;
    void syncRoot();
  }, [isReady, autoSync, token, isSyncing, syncedData, isTokenInvalid]);

  // Rafraîchit le catalogue en tâche de fond à l'ouverture de l'application et au
  // retour au premier plan, s'il n'a pas été relu en entier depuis 6 heures.
  // Même récupération que le bouton de synchronisation, mais sans écran de
  // chargement ni retour à la racine : le dossier ouvert reste affiché, et une
  // erreur réseau passe sous silence. Sans catalogue enregistré, la première
  // synchronisation reste la visible (bouton ou synchronisation automatique).
  const backgroundRefreshingRef = useRef(false);
  const lastBackgroundAttemptRef = useRef(0);
  const backgroundRefreshRef = useRef<() => void>(() => { });
  backgroundRefreshRef.current = () => {
    if (!isReady || !isHydrated || !syncedData || !token || isTokenInvalid || isSyncing) return;
    if (backgroundRefreshingRef.current) return;
    const now = Date.now();
    // Une date dans le futur (horloge changée) ne doit pas bloquer le rafraîchissement.
    const sinceFullSync = now - Math.min(lastFullSyncRef.current, now);
    if (sinceFullSync < BACKGROUND_REFRESH_MIN_GAP_MS) return;
    if (now - lastBackgroundAttemptRef.current < BACKGROUND_REFRESH_RETRY_MS) return;
    backgroundRefreshingRef.current = true;
    lastBackgroundAttemptRef.current = now;
    void (async () => {
      try {
        const nodes = await fetchFolderTreeUpToDepth(token, groupId, topicId, 4);
        if (nodes && nodes.length > 0) {
          setSyncedData((prev) => (prev ? mergeTrees(nodes, prev) : nodes));
          setHasFullSynced(true);
          markFullSync();
          setStatus((prev: any) => ({ ...prev, lastSync: Date.now() }));
          await AsyncStorage.setItem(STORAGE_KEYS.hasFullSynced, "true");
        }
      } catch (err) {
        console.warn("Background refresh failed", err);
      } finally {
        backgroundRefreshingRef.current = false;
      }
    })();
  };

  const hasSyncedData = !!syncedData;
  useEffect(() => {
    backgroundRefreshRef.current();
  }, [isReady, isHydrated, hasSyncedData, token, isTokenInvalid]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") backgroundRefreshRef.current();
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    const handle = setTimeout(() => setDebouncedQuery(searchQuery), 180);
    return () => clearTimeout(handle);
  }, [searchQuery]);

  // Save as soon as an item is added, removed or changes status; progress-only
  // changes are saved at most every DOWNLOADS_SAVE_INTERVAL_MS.
  const lastDownloadsSaveRef = useRef({ statusKey: "", at: 0 });
  useEffect(() => {
    const statusKey = downloads.map((d) => `${d.id}:${d.status}`).join("|");
    const now = Date.now();
    const last = lastDownloadsSaveRef.current;
    if (statusKey === last.statusKey && now - last.at < DOWNLOADS_SAVE_INTERVAL_MS) return;
    lastDownloadsSaveRef.current = { statusKey, at: now };
    saveDownloadsToStorage(downloads);
  }, [downloads]);

  // Sequential downloads: only MAX_CONCURRENT_DOWNLOADS active at a time, in order of creation
  useEffect(() => {
    const active = downloads.filter((d) => d.status === "downloading").length;
    const starting = startingRef.current.size;
    // Only 3 download at a time
    if (active + starting >= MAX_CONCURRENT_DOWNLOADS) return;
    // Find the oldest pending download (by createdAt) to respect insertion order
    const pendingDownloads = downloads
      .filter((d) => d.status === "pending" && !startingRef.current.has(d.id))
      .sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());
    const next = pendingDownloads[0];
    if (next) void processDownload(next);
  }, [downloads]);

  const currentFolder = navPath.length > 0 ? navPath[navPath.length - 1] : null;
  const rawCurrentNodes = (currentFolder?.children ?? syncedData ?? []) as VkNode[];

  /**
   * Applique des champs à des nœuds de l'arbre et du chemin, par id. Ne recrée que
   * les nœuds modifiés et leurs parents (l'arbre compte des milliers de séries).
   */
  const patchNodes = (
    patches: Record<string, Partial<VkNode>>,
    accept: (n: VkNode) => boolean = () => true,
  ) => {
    const apply = (nodes: VkNode[]): VkNode[] => {
      let changed = false;
      const next = nodes.map((n) => {
        const patch = patches[n.id] && accept(n) ? patches[n.id] : undefined;
        const children = n.children ? apply(n.children) : n.children;
        if (!patch && children === n.children) return n;
        changed = true;
        return { ...n, ...patch, children };
      });
      return changed ? next : nodes;
    };
    setSyncedData((prev) => (prev ? apply(prev) : prev));
    setNavPath((prev) => apply(prev));
  };

  /*
   * Cache disque des jaquettes et stats des séries, séparé du catalogue : il survit
   * aux synchronisations et s'affiche dès l'ouverture d'un dossier, avant VK.
   * Les stats sont relues après STATS_TTL_MS, les jaquettes après COVER_TTL_MS.
   */
  const topicMetaRef = useRef<Record<string, TopicMeta>>({});
  const [topicMetaLoaded, setTopicMetaLoaded] = useState(false);
  const topicMetaSaveRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    AsyncStorage.getItem(TOPIC_META_KEY)
      .then((raw) => { if (raw) topicMetaRef.current = JSON.parse(raw) || {}; })
      .catch(() => { })
      .finally(() => setTopicMetaLoaded(true));
  }, []);
  const recordTopicMeta = (entries: Record<string, TopicMeta>) => {
    Object.entries(entries).forEach(([id, meta]) => {
      topicMetaRef.current[id] = { ...topicMetaRef.current[id], ...meta };
    });
    if (topicMetaSaveRef.current) clearTimeout(topicMetaSaveRef.current);
    topicMetaSaveRef.current = setTimeout(() => {
      AsyncStorage.setItem(TOPIC_META_KEY, JSON.stringify(topicMetaRef.current)).catch(() => { });
    }, 2000);
  };

  // Jaquettes et stats des séries affichées : d'abord le cache, puis VK pour ce qui
  // manque ou a vieilli. Chaque série n'est demandée qu'une fois par session.
  const coverRequestedRef = useRef(new Set<string>());
  const statsRequestedRef = useRef(new Set<string>());
  useEffect(() => {
    // Racine : catégories ; 1er niveau : genres (sujets d'index). Les séries commencent au 2e niveau.
    if (!topicMetaLoaded || navPath.length < 2) return;
    const now = Date.now();
    const series = rawCurrentNodes.filter((n) => n.type !== "file" && n.vkTopicId);
    if (series.length === 0) return;

    const fromCache: Record<string, Partial<VkNode>> = {};
    series.forEach((n) => {
      const meta = topicMetaRef.current[n.id];
      if (!meta) return;
      const patch: Partial<VkNode> = {};
      if (!n.coverUrl && meta.coverUrl) patch.coverUrl = meta.coverUrl;
      if (meta.statsAt && meta.statsAt > (n.statsAt ?? 0)) {
        Object.assign(patch, { likes: meta.likes, messages: meta.messages, updated: meta.updated, statsAt: meta.statsAt });
      }
      if (Object.keys(patch).length > 0) fromCache[n.id] = patch;
    });
    if (Object.keys(fromCache).length > 0) patchNodes(fromCache);

    if (!token || isTokenInvalid) return;
    // Pas d'annulation : appliquer les résultats après avoir quitté le dossier est sans risque.
    const needCovers = series.filter((n) => {
      const meta = topicMetaRef.current[n.id];
      const known = n.coverUrl || meta?.coverUrl || (meta?.coverAt && now - meta.coverAt < COVER_TTL_MS);
      return !known && !coverRequestedRef.current.has(n.id);
    });
    if (needCovers.length > 0) {
      needCovers.forEach((n) => coverRequestedRef.current.add(n.id));
      const found = new Set<string>();
      void fetchTopicCovers(token, needCovers, (covers) => {
        const patches: Record<string, Partial<VkNode>> = {};
        const metas: Record<string, TopicMeta> = {};
        Object.entries(covers).forEach(([id, coverUrl]) => {
          found.add(id);
          patches[id] = { coverUrl };
          metas[id] = { coverUrl, coverAt: Date.now() };
        });
        patchNodes(patches, (n) => !n.coverUrl);
        recordTopicMeta(metas);
      }).then(() => {
        // Sans photo dans le sujet : on ne redemande pas avant COVER_TTL_MS.
        const misses: Record<string, TopicMeta> = {};
        needCovers.forEach((n) => { if (!found.has(n.id)) misses[n.id] = { coverAt: Date.now() }; });
        if (Object.keys(misses).length > 0) recordTopicMeta(misses);
      });
    }

    const needStats = series.filter((n) => {
      const statsAt = Math.max(n.statsAt ?? 0, topicMetaRef.current[n.id]?.statsAt ?? 0);
      return now - statsAt > STATS_TTL_MS && !statsRequestedRef.current.has(n.id);
    });
    if (needStats.length > 0) {
      needStats.forEach((n) => statsRequestedRef.current.add(n.id));
      void fetchTopicStats(token, needStats, (stats) => {
        const statsAt = Date.now();
        const patches: Record<string, Partial<VkNode>> = {};
        Object.entries(stats).forEach(([id, st]) => { patches[id] = { ...st, statsAt }; });
        patchNodes(patches);
        recordTopicMeta(patches as Record<string, TopicMeta>);
      });
    }
  }, [currentFolder?.id, rawCurrentNodes, token, isTokenInvalid, topicMetaLoaded]);

  const currentNodes = useMemo(() => {
    const q = normalizeText(debouncedQuery);
    if (!q) return rawCurrentNodes;
    const words = q.split(" ").filter(Boolean);
    if (words.length === 0) return rawCurrentNodes;
    return rawCurrentNodes.filter((n) => {
      const title = normalizeText(n.title || "");
      // All words must be present somewhere in the title (flexible search)
      return words.every((w) => title.includes(w));
    });
  }, [rawCurrentNodes, debouncedQuery]);

  // Walking and normalizing the whole catalog is only worth it while searching;
  // otherwise every opened folder (a new syncedData) would rebuild it.
  const isSearching = normalizeText(debouncedQuery).length > 0;
  const searchIndex = useMemo(() => {
    if (!syncedData || !isSearching) return [];
    const index: Array<{ id: string; node: VkNode; normalizedTitle: string }> = [];
    const stack: VkNode[] = [...syncedData];
    const seenIds = new Set<string>();
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node) continue;
      if (seenIds.has(node.id)) continue;
      seenIds.add(node.id);
      index.push({ id: node.id, node, normalizedTitle: normalizeText(node.title || "") });
      if (node.children && node.children.length > 0) {
        stack.push(...node.children);
      }
    }
    return index;
  }, [syncedData, isSearching]);

  const globalSearchNodes = useMemo(() => {
    const q = normalizeText(debouncedQuery);
    if (!q || !syncedData) return [];
    const words = q.split(" ").filter(Boolean);
    if (words.length === 0) return [];
    const results: VkNode[] = [];
    const seenIds = new Set<string>();
    const MAX_RESULTS = 100;
    for (const entry of searchIndex) {
      if (results.length >= MAX_RESULTS) break;
      if (seenIds.has(entry.id)) continue;
      // All words must be present somewhere in the title (flexible search)
      const matches = words.every((w) => entry.normalizedTitle.includes(w));
      if (!matches) continue;
      seenIds.add(entry.id);
      results.push(entry.node);
    }
    return results;
  }, [syncedData, debouncedQuery, searchIndex]);

  const goHome = () => setNavPath([]);
  const goUp = (index?: number) => {
    setNavPath((prev) => {
      if (index === undefined) return prev.slice(0, -1);
      return prev.slice(0, index + 1);
    });
  };

  const downloadSubFolder = (node: VkNode) => {
    const current = navPath.length > 0 ? navPath[navPath.length - 1] : null;
    let parent: VkNode | null;
    if (current?.children?.some((c) => c.id === node.id)) {
      parent = current;
    } else {
      const path = resolvePath(syncedData, node.id);
      parent = path && path.length > 1 ? path[path.length - 2] : null;
    }
    const name = parent?.title || node.title.replace(/\.[a-z0-9]{2,5}$/i, "");
    return safeFilename(name).replace(/^[\s.]+|[\s.]+$/g, "") || undefined;
  };

  const addDownload = async (node: VkNode) => {
    if (node.type !== "file" || !node.url) { setError(t.browser.errorNoUrl); return; }
    if (isBlockedFileType(node)) { setError(t.downloads.errorBlockedType); return; }
    // Check if download folder is configured
    if (!downloadPath || downloadPath.trim() === "") {
      setError(t.downloads.errorNoFolder || "Configurez un dossier de téléchargement dans les paramètres");
      return;
    }
    const exists = downloads.find(d => d.url === node.url && (d.status === 'downloading' || d.status === 'pending' || d.status === 'completed' || d.status === 'paused'));
    if (exists) return;
    setError(null);
    const id = `${node.id}-${Date.now()}`;
    const item: DownloadItem = {
      id, title: node.title, url: node.url, progress: 0, status: "pending",
      extension: node.extension, speed: "", createdAt: new Date().toISOString(),
      size: node.sizeBytes ? formatBytes(node.sizeBytes) : undefined,
      totalBytes: node.sizeBytes,
      resumeData: null,
      vkOwnerId: node.vkOwnerId,
      vkDocId: node.vkDocId,
      vkAccessKey: node.vkAccessKey,
      subFolder: downloadSubFolder(node),
    };
    setDownloads((prev) => [item, ...prev]);
    // Note: On ne notifie plus ici car le DownloadManager affiche sa propre notification avec barre de progression
  };

  const pauseDownload = async (id: string) => {
    startAttemptRef.current.delete(id);
    // First update status to paused
    setDownloads(prev => prev.map(d => d.id === id ? { ...d, status: 'paused', speed: "" } : d));

    // iOS / Expo Resumable - try to pause and save resume data
    const resumable = resumablesRef.current.get(id);
    if (resumable) {
      try {
        const state = await resumable.pauseAsync();
        if (state?.resumeData) {
          upsertDownload(id, { resumeData: state.resumeData });
        }
      } catch (e) {
        console.warn("Error pausing resumable:", e);
      }
    }

    // Android: Use native module to pause (keeps partial file)
    if (Platform.OS === 'android') {
      await nativeDownload.pauseDownload(id);
    }

    startingRef.current.delete(id);
    clearSpeed(speedRef, id);

    // Show paused notification
    const current = downloads.find(d => d.id === id);
    if (current) {
      NativeNotification.cancelNotification(id);
      NativeNotification.showPausedNotification(id, current.title, current.progress);
    }
  };

  const resumeDownload = async (id: string) => {
    const current = downloads.find(d => d.id === id);
    if (!current || current.status === 'downloading') return;

    // Clear paused notification
    NativeNotification.cancelNotification(id);

    // iOS: Try to use existing resumable first
    const resumable = resumablesRef.current.get(id);
    if (resumable && current.resumeData) {
      console.log("Resuming with existing resumable and resumeData");
      setDownloads(prev => prev.map(d => d.id === id ? { ...d, status: 'downloading', speed: "" } : d));
      startingRef.current.add(id);
      clearSpeed(speedRef, id);
      try {
        const result = await resumable.resumeAsync();
        if (result) {
          await completeIosDownload(current, result);
        }
        return;
      } catch (e) {
        console.warn("Resume failed, will restart:", e);
        resumablesRef.current.delete(id);
        startingRef.current.delete(id);
      }
    }

    // Les données de reprise iOS persistées contiennent l'ancienne URL signée VK.
    // Après un redémarrage elle peut être expirée et réinjecter une requête sans nos
    // en-têtes. Un redémarrage propre est plus sûr qu'une reprise corrompue.
    if (current.resumeData && current.path) {
      console.log("Discarding stale persisted iOS resume data and restarting safely");
      await FileSystem.deleteAsync(current.path, { idempotent: true }).catch(() => undefined);
      resumablesRef.current.delete(id);
      startingRef.current.delete(id);
      clearSpeed(speedRef, id);
      setDownloads(prev => prev.map(d => d.id === id ? {
        ...d,
        status: 'pending',
        progress: 0,
        speed: "",
        resumeData: null,
        path: undefined,
      } : d));
      return;
    }

    // Android: Resume using Surgical Method
    if (Platform.OS === 'android') {
      // Prevent double-start race condition
      if (startingRef.current.has(id)) {
        console.log("Resume skipped - already starting:", current.title);
        return;
      }
      startingRef.current.add(id);
      startAttemptRef.current.set(id, {});

      console.log("Resuming via Surgical Method for:", current.title);
      setDownloads(prev => prev.map(d => d.id === id ? { ...d, status: 'downloading', speed: "" } : d));

      try {
        await runAndroidDownload(current);
      } catch (e: any) {
        console.log("Resume failed:", e);
        startingRef.current.delete(id); // Clean up on failure
        const isCanceled = e?.message?.includes('canceled') || e?.message?.includes('Canceled');
        if (!isCanceled) {
          upsertDownload(id, { status: "error", speed: "", errorReason: downloadFailureReason(e) });
        }
      }
      return;
    }

    // Fallback: restart download from beginning
    console.log("No partial file found, restarting download");
    setDownloads(prev => prev.map(d => d.id === id ? { ...d, status: 'pending', progress: 0, speed: "", resumeData: null } : d));
  };

  const cancelDownload = async (id: string, silent: boolean = false) => {
    const item = downloads.find((d) => d.id === id);
    startAttemptRef.current.delete(id);
    setDownloads(prev => prev.map(d => d.id === id ? { ...d, status: 'canceled', speed: "", resumeData: null } : d));

    // Android: Use native module to cancel and delete file
    if (Platform.OS === 'android') {
      // Unfinished only: for a completed download, `path` is the user's comic.
      const unfinished = item?.status === 'paused' || item?.status === 'downloading';
      const partialUri = unfinished && item?.path && isSafUri(item.path) ? item.path : undefined;
      await nativeDownload.cancelDownload(id, true, partialUri); // true = delete partial file
    }

    // Cancel iOS resumable if exists
    const resumable = resumablesRef.current.get(id);
    if (resumable) {
      try { await resumable.pauseAsync(); } catch { }
      resumablesRef.current.delete(id);
    }

    startingRef.current.delete(id);
    clearSpeed(speedRef, id);

    // Cancel notification
    NativeNotification.cancelNotification(id);
    if (item && !silent) {
      NativeNotification.showCancelledNotification(id, item.title);
    }

    // Also delete the temp file if it exists
    if (item) {
      const tempPath = getTempFilePath(item.id, item.extension);
      try {
        if (Platform.OS === "android") {
          await ReactNativeBlobUtil.fs.unlink(tempPath);
        }
      } catch { }
    }

    if (item?.path && Platform.OS !== 'android') {
      try {
        await FileSystem.deleteAsync(item.path, { idempotent: true });
      } catch { }
    }
  };

  const removeDownload = async (id: string) => {
    await cancelDownload(id, true);
    setDownloads(prev => prev.filter(d => d.id !== id));
  };

  const downloadAll = async (nodes: VkNode[]) => {
    const files = nodes.filter(n => n.type === 'file' && n.url);
    for (const file of files) {
      await addDownload(file);
      await sleep(50);
    }
  };

  const cancelAll = async () => {
    const active = downloads.filter(d => ['downloading', 'pending', 'paused'].includes(d.status));
    await Promise.all(active.map(d => cancelDownload(d.id).catch(e => console.log("Cancel error", e))));
  };

  const clearCache = async () => {
    setSyncedData(null);
    setNavPath([]);
    await AsyncStorage.removeItem(STORAGE_KEYS.syncedData);
    setHasFullSynced(false);
    await AsyncStorage.removeItem(STORAGE_KEYS.hasFullSynced);

    // Clear reader cache
    try {
      const readerCache = `${FileSystem.cacheDirectory}reader-cache/`;
      const info = await FileSystem.getInfoAsync(readerCache);
      if (info.exists) {
        await FileSystem.deleteAsync(readerCache, { idempotent: true });
      }
    } catch (e) {
      console.warn("Error clearing reader cache:", e);
    }
  };

  const retryDownload = async (id: string) => {
    const item = downloads.find((d) => d.id === id);
    if (!item) return;
    // Clear retry count on manual retry
    clearRetryCount(id);
    // First update the state to pending
    setDownloads(prev => prev.map(d =>
      d.id === id ? { ...d, progress: 0, speed: "", status: "pending" as const, resumeData: null } : d
    ));
  };

  const clearDownloads = async () => {
    await cancelAll();
    setDownloads([]);
    AsyncStorage.removeItem(STORAGE_KEYS.downloads);
  };

  // Screens get wrappers with a fixed identity that call this render's functions,
  // so memoized rows don't re-render on every progress tick and no caller keeps
  // a stale copy of `downloads`.
  const downloadActionsRef = useRef<DownloadActions | null>(null);
  downloadActionsRef.current = {
    addDownload, pauseDownload, resumeDownload, cancelDownload, removeDownload,
    retryDownload, clearDownloads, downloadAll, cancelAll,
  };
  const downloadActions = useMemo<DownloadActions>(() => ({
    addDownload: (node) => downloadActionsRef.current!.addDownload(node),
    pauseDownload: (id) => downloadActionsRef.current!.pauseDownload(id),
    resumeDownload: (id) => downloadActionsRef.current!.resumeDownload(id),
    cancelDownload: (id, silent) => downloadActionsRef.current!.cancelDownload(id, silent),
    removeDownload: (id) => downloadActionsRef.current!.removeDownload(id),
    retryDownload: (id) => downloadActionsRef.current!.retryDownload(id),
    clearDownloads: () => downloadActionsRef.current!.clearDownloads(),
    downloadAll: (nodes) => downloadActionsRef.current!.downloadAll(nodes),
    cancelAll: () => downloadActionsRef.current!.cancelAll(),
  }), []);

  const resetLibrary = async () => {
    // Through the stable wrapper: this function is memoized without `downloads`.
    await downloadActions.cancelAll();
    setDownloads([]);
    await AsyncStorage.removeItem(STORAGE_KEYS.downloads);
    await clearCache();
    const dir = getDownloadDirUri();
    if (dir) {
      try {
        if (Platform.OS === "android" && !dir.startsWith("file://")) {
          const exists = await ReactNativeBlobUtil.fs.exists(dir);
          if (exists) await ReactNativeBlobUtil.fs.unlink(dir);
        } else {
          const info = await FileSystem.getInfoAsync(dir);
          if (info.exists) await FileSystem.deleteAsync(dir, { idempotent: true });
        }
      } catch { }
      await ensureDir(dir);
    }
  };

  const deleteLocalFile = async (uri: string) => {
    try {
      if (Platform.OS === "android" && !uri.startsWith("content://")) {
        const path = uri.startsWith("file://") ? uri.substring(7) : uri;
        await ReactNativeBlobUtil.fs.unlink(path);
      } else {
        await FileSystem.deleteAsync(uri, { idempotent: true });
      }
    } catch (e) {
      console.warn("deleteLocalFile error:", e);
    }
  };

  // Cleanup foreground service on unmount
  useEffect(() => {
    return () => {
      if (foregroundServiceActiveRef.current) {
        foregroundServiceActiveRef.current = false;
        NativeNotification.stopForegroundService();
        console.log('[ForegroundService] Cleanup on unmount');
      }
    };
  }, []);

  /**
   * Lit sur VK les séries dont on ne connaît pas encore les fichiers (toutes
   * catégories ; la synchro de démarrage ne descend jusqu'aux fichiers que pour
   * une seule). 25 sujets par appel execute. Le catalogue est complété au fur et
   * à mesure, puis renvoyé. Séries = 3e niveau de l'arbre (catégorie > genre > série).
   */
  const loadMissingSeriesFiles = async (
    onProgress: (done: number, total: number) => void,
    isCancelled: () => boolean,
  ): Promise<VkNode[] | null> => {
    const tree = syncedDataRef.current;
    if (!tree || !token || isTokenInvalid) return tree;
    const missing: VkNode[] = [];
    const seen = new Set<string>();
    const walk = (nodes: VkNode[], depth: number) => {
      for (const n of nodes) {
        if (n.type === "file") continue;
        if (depth >= 2) {
          const hasFiles = n.children?.some((c) => c.type === "file");
          if (!n.isLoaded && !hasFiles && n.vkGroupId && n.vkTopicId && !seen.has(n.id)) {
            seen.add(n.id);
            missing.push(n);
          }
          continue;
        }
        if (n.children) walk(n.children, depth + 1);
      }
    };
    walk(tree, 0);
    const CHUNK = 125; // 5 appels execute de 25 sujets en parallèle
    let latest = tree;
    for (let i = 0; i < missing.length && !isCancelled(); i += CHUNK) {
      onProgress(i, missing.length);
      if (i > 0) await new Promise((r) => setTimeout(r, SERIES_CHUNK_PAUSE_MS));
      try {
        const expanded = await expandNodesStructure(token, missing.slice(i, i + CHUNK));
        const byId = new Map(expanded.filter((n) => n.isLoaded).map((n) => [n.id, n]));
        const replace = (nodes: VkNode[]): VkNode[] => nodes.map((n) => {
          const fresh = byId.get(n.id);
          if (fresh) return mergeTrees([fresh], [n])[0];
          return n.children ? { ...n, children: replace(n.children) } : n;
        });
        latest = replace(syncedDataRef.current || latest);
        syncedDataRef.current = latest;
        setSyncedData(latest);
      } catch (e) {
        // Insister pendant que VK limite les requêtes aggraverait les choses : la suite
        // sera lue à l'export suivant.
        console.warn("Chargement des séries pour l'export interrompu", e);
        break;
      }
    }
    onProgress(missing.length, missing.length);
    saveSyncedData();
    return latest;
  };

  const value = useMemo<AppDataContextType>(() => ({
    syncedData, navPath, isSyncing, isLoadingNode, error, searchQuery, setSearchQuery,
    hasFullSynced, currentNodes, currentFolder, syncRoot, syncAll, resetLibrary, openNode, goHome, goUp, refreshCurrent,
    clearCache, getDownloadDirUri, loadMissingSeriesFiles, deleteLocalFile, globalSearchNodes,
    readingFile, setReadingFile,
  }), [
    syncedData, navPath, isSyncing, isLoadingNode, error, searchQuery,
    hasFullSynced, currentNodes, currentFolder, readingFile,
    globalSearchNodes, token, groupId, topicId, isReady, autoSync, downloadPath, t, isTokenInvalid
  ]);

  const downloadsValue = useMemo<DownloadsContextType>(
    () => ({ downloads, ...downloadActions }),
    [downloads, downloadActions],
  );

  return (
    <AppDataContext.Provider value={value}>
      <DownloadsContext.Provider value={downloadsValue}>
        {children}
      </DownloadsContext.Provider>
    </AppDataContext.Provider>
  );
};

export const useAppData = () => {
  const ctx = useContext(AppDataContext);
  if (!ctx) throw new Error("useAppData must be used within AppDataProvider");
  return ctx;
};

export const useDownloads = () => {
  const ctx = useContext(DownloadsContext);
  if (!ctx) throw new Error("useDownloads must be used within AppDataProvider");
  return ctx;
};
