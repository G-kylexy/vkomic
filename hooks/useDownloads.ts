
import { useState, useEffect, useRef, useCallback } from "react";
import { DownloadItem, VkNode } from "../types";
import { DEFAULT_DOWNLOAD_PATH, UI } from "../utils/constants";
import { formatBytes, formatSpeed } from "../utils/formatters";
import { idbDel, idbGet, idbGetByPrefix, idbSet, migrateLocalStorageJsonToIdb } from "../utils/storage";
import { tauriFs, tauriEvents } from "../lib/tauri";
import { getCurrentTranslations } from "../i18n";

const MAX_ACTIVE_DOWNLOADS = 2;
const MAX_SUBFOLDER_LENGTH = 96;
const RECENT_REFRESH_GRACE_MS = 60_000;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const fnv1aHex = (input: string): string => {
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i++) {
        hash ^= input.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, "0");
};

const sanitizeSubFolder = (raw: string): string => {
    let safe = raw
        .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "")
        .replace(/^[\s.]+|[\s.]+$/g, "");
    if (!safe) return "";
    if (WINDOWS_RESERVED_NAME.test(safe)) {
        safe = `_${safe}`;
    }
    if (safe.length > MAX_SUBFOLDER_LENGTH) {
        const suffix = `_${fnv1aHex(raw)}`;
        const prefix = safe
            .slice(0, MAX_SUBFOLDER_LENGTH - suffix.length)
            .replace(/[\s.\-_]+$/g, "");
        safe = `${prefix || "folder"}${suffix}`;
    }
    return safe;
};

const getDownloadTarget = (download: DownloadItem, downloadPath: string) => {
    if (!downloadPath || downloadPath === DEFAULT_DOWNLOAD_PATH) return null;

    let fileName = download.title;
    if (download.extension) {
        const ext = download.extension.toLowerCase();
        if (ext && ext !== "file" && !fileName.toLowerCase().endsWith(`.${ext}`)) {
            fileName = `${fileName}.${ext}`;
        }
    }

    let directory = downloadPath;
    if (download.subFolder) {
        // Folder titles come from the VK board: sanitize illegal chars, reserved
        // Windows names, and overly long series titles so paths stay under MAX_PATH.
        const safeSubFolder = sanitizeSubFolder(download.subFolder);
        if (safeSubFolder.length > 0) {
            const separator = downloadPath.includes("\\") ? "\\" : "/";
            const cleanPath = downloadPath.endsWith(separator) ? downloadPath.slice(0, -1) : downloadPath;
            directory = `${cleanPath}${separator}${safeSubFolder}`;
        }
    }

    return { directory, fileName };
};

export interface DownloadTopicContext {
    vkGroupId?: string;
    vkTopicId?: string;
}

/** Current download link of an item, or null to keep the stored one. */
export type ResolveDownloadUrl = (
    download: DownloadItem,
    options?: { forceRefresh?: boolean },
) => Promise<string | null>;

const mapRustErrorReason = (reason: unknown): DownloadItem["errorReason"] => {
    switch (reason) {
        case "vk_unavailable":
            return "vkUnavailable";
        case "vk_deleted":
            return "vkDeleted";
        case "vk_rate_limited":
            return "vkRateLimited";
        case "vk_link_expired":
            return "vkLinkExpired";
        case "network_error":
            return "networkError";
        case "fs_error":
            return "fsError";
        case "http_error":
            return "httpError";
        default:
            return undefined;
    }
};

export const useDownloads = (
    downloadPath: string,
    resolveDownloadUrl?: ResolveDownloadUrl,
    isReady: boolean = true,
) => {
    const [downloads, setDownloads] = useState<DownloadItem[]>([]);
    const [downloadsHydrated, setDownloadsHydrated] = useState(false);
    const [queueTick, setQueueTick] = useState(0);
    const downloadsRef = useRef(downloads);
    const missingDownloadPathAlertedRef = useRef(false);
    const lastUpdateByIdRef = useRef<Map<string, number>>(new Map());
    // Items currently resolving a fresh URL or actively running in Rust.
    // Gating to MAX_ACTIVE_DOWNLOADS keeps later batch items in React until
    // their turn starts, so their VK links are refreshed right before download.
    const inFlightIdsRef = useRef<Set<string>>(new Set());
    const forceRefreshIdsRef = useRef<Set<string>>(new Set());
    const autoRefreshedIdsRef = useRef<Set<string>>(new Set());
    const refreshedAtRef = useRef<Map<string, number>>(new Map());
    const resolveDownloadUrlRef = useRef(resolveDownloadUrl);
    resolveDownloadUrlRef.current = resolveDownloadUrl;
    // Latest enqueue attempt per download: a cancel + retry during the VK call starts a new one.
    const enqueueAttemptsRef = useRef(new Map<string, object>());
    // Stops still in progress in Rust: a quick resume waits for them, so two
    // workers never write the same partial file.
    const stoppingRef = useRef(new Map<string, Promise<void>>());

    const nudgeQueue = useCallback(() => {
        setQueueTick((tick) => tick + 1);
    }, []);

    const stopInRust = useCallback((id: string) => {
        const stop: Promise<void> = tauriFs.cancelDownload(id)
            .then(() => undefined, console.error)
            .finally(() => {
                if (stoppingRef.current.get(id) === stop) stoppingRef.current.delete(id);
            });
        stoppingRef.current.set(id, stop);
    }, []);

    // Helper to keep ref in sync
    useEffect(() => {
        downloadsRef.current = downloads;
    }, [downloads]);

    // Reset alert flag when download path changes
    useEffect(() => {
        if (downloadPath && downloadPath !== DEFAULT_DOWNLOAD_PATH) {
            missingDownloadPathAlertedRef.current = false;
        }
    }, [downloadPath]);

    // 1. Hydration
    useEffect(() => {
        let cancelled = false;
        const normalize = (items: DownloadItem[]) =>
            items.map((d) =>
                d.status === "downloading" ? { ...d, status: "paused" as const } : d
            );

        const hydrate = async () => {
            try {
                const prefix = "vk_download_";
                const granularItems = await idbGetByPrefix<DownloadItem>(prefix);

                let items: DownloadItem[] = [];
                if (granularItems.length > 0) {
                    items = granularItems;
                } else {
                    const stored =
                        (await idbGet<DownloadItem[]>("vk_downloads")) ??
                        (await migrateLocalStorageJsonToIdb<DownloadItem[]>("vk_downloads"));

                    if (Array.isArray(stored)) {
                        items = stored;
                        // Migration: save granularly and delete legacy
                        await Promise.all(items.map(item => idbSet(prefix + item.id, item)));
                        await idbDel("vk_downloads");
                    }
                }

                if (cancelled) return;
                setDownloads(normalize(items));
            } catch {
                if (cancelled) return;
                setDownloads([]);
            } finally {
                if (!cancelled) setDownloadsHydrated(true);
            }
        };
        hydrate();
        return () => { cancelled = true; };
    }, []);

    // 2. Add Download
    const addDownload = useCallback((
        node: VkNode,
        subFolder?: string,
        topicContext?: DownloadTopicContext,
    ) => {
        if (!node.url && (!node.vkOwnerId || !node.id)) return;

        if (!downloadPath || downloadPath === DEFAULT_DOWNLOAD_PATH) {
            if (!missingDownloadPathAlertedRef.current) {
                window.alert(
                    getCurrentTranslations().downloads.noFolderAlert,
                );
                missingDownloadPathAlertedRef.current = true;
            }
            const id = node.id || Math.random().toString(36).substr(2, 9);
            const formattedSize = formatBytes(node.sizeBytes);

            setDownloads((prev) => {
                const existingIndex = prev.findIndex((d) => d.id === id);
                if (existingIndex >= 0) return prev;
                const errorDownload: DownloadItem = {
                    id, title: node.title, url: node.url, progress: 0,
                    status: "error", extension: node.extension, speed: "Dossier non configuré",
                    createdAt: new Date().toISOString(), size: formattedSize,
                };
                return [errorDownload, ...prev];
            });
            return;
        }

        const id = node.id || Math.random().toString(36).substr(2, 9);
        const formattedSize = formatBytes(node.sizeBytes);
        autoRefreshedIdsRef.current.delete(id);

        setDownloads((prev) => {
            const existingIndex = prev.findIndex((d) => d.id === id);
            const existing = existingIndex >= 0 ? prev[existingIndex] : undefined;

            if (
                existing &&
                ["pending", "downloading", "paused", "completed"].includes(existing.status)
            ) {
                return prev;
            }

            const newDownload: DownloadItem = {
                id,
                title: node.title,
                url: node.url || existing?.url,
                progress: 0,
                status: "pending",
                extension: node.extension ?? existing?.extension,
                speed: "0 MB/s",
                createdAt: new Date().toISOString(),
                size: existing && existing.size ? existing.size : formattedSize,
                totalBytes: node.sizeBytes ?? existing?.totalBytes,
                path: existing?.path,
                subFolder: subFolder ?? existing?.subFolder,
                vkGroupId: topicContext?.vkGroupId ?? existing?.vkGroupId,
                vkTopicId: topicContext?.vkTopicId ?? existing?.vkTopicId,
                vkOwnerId: node.vkOwnerId ?? existing?.vkOwnerId,
                vkDocId: node.vkDocId || node.id.replace(/^doc_(?:-?\d+_)?/, ""),
                vkAccessKey: node.vkAccessKey ?? existing?.vkAccessKey,
                errorReason: undefined,
                errorDetail: undefined,
            };

            if (existing) {
                const newList = [...prev];
                newList.splice(existingIndex, 1);
                return [newDownload, ...newList];
            }

            return [newDownload, ...prev];
        });
    }, [downloadPath]);

    // 3. Queue Management
    const downloadStatusKey = downloads.map(d => `${d.id}:${d.status}`).join(',');

    useEffect(() => {
        if (!downloadsHydrated || !isReady) return;

        const snapshot = downloadsRef.current;
        const inFlight = inFlightIdsRef.current;

        // Drop IDs that are no longer pending or downloading.
        const activeOrPendingIds = new Set(
            snapshot
                .filter((item) => item.status === "pending" || item.status === "downloading")
                .map((item) => item.id),
        );
        for (const id of Array.from(inFlight)) {
            if (!activeOrPendingIds.has(id)) {
                inFlight.delete(id);
            }
        }

        if (!downloadPath || downloadPath === DEFAULT_DOWNLOAD_PATH) return;

        for (let index = snapshot.length - 1; index >= 0; index--) {
            if (inFlight.size >= MAX_ACTIVE_DOWNLOADS) break;

            const d = snapshot[index];
            if (d.status !== "pending") continue;
            if (inFlight.has(d.id)) continue;

            const target = getDownloadTarget(d, downloadPath);
            if (!target) continue;

            inFlight.add(d.id);

            const forceRefresh = forceRefreshIdsRef.current.has(d.id);
            forceRefreshIdsRef.current.delete(d.id);

            // Stored VK links expire: ask VK for the current one right as this
            // download enters an active slot.
            const attempt = {};
            enqueueAttemptsRef.current.set(d.id, attempt);

            const startDownload = async () => {
                await stoppingRef.current.get(d.id);

                let resolvedUrl: string | null = null;
                if (resolveDownloadUrlRef.current) {
                    resolvedUrl = await resolveDownloadUrlRef.current(d, { forceRefresh }).catch(() => null);
                }

                // Cancelled, paused or restarted while VK was answering: the slot was
                // already freed, and may now belong to the newer attempt.
                if (enqueueAttemptsRef.current.get(d.id) !== attempt) return;
                if (downloadsRef.current.find((item) => item.id === d.id)?.status !== "pending") {
                    inFlight.delete(d.id);
                    nudgeQueue();
                    return;
                }

                const finalUrl = resolvedUrl || d.url;
                if (!finalUrl) {
                    inFlight.delete(d.id);
                    setDownloads((prev) =>
                        prev.map((item) =>
                            item.id === d.id && item.status === "pending"
                                ? {
                                    ...item,
                                    status: "error",
                                    speed: "",
                                    errorReason: "vkLinkExpired",
                                    errorDetail: "Missing download URL",
                                }
                                : item,
                        ),
                    );
                    nudgeQueue();
                    return;
                }

                if (resolvedUrl) {
                    if (forceRefresh) {
                        refreshedAtRef.current.set(d.id, Date.now());
                    }
                    if (resolvedUrl !== d.url) {
                        setDownloads((prev) =>
                            prev.map((item) =>
                                item.id === d.id ? { ...item, url: resolvedUrl } : item,
                            ),
                        );
                    }
                }

                try {
                    await tauriFs.queueDownload(
                        d.id,
                        finalUrl,
                        target.directory,
                        target.fileName,
                        d.totalBytes,
                    );
                } catch (err) {
                    inFlight.delete(d.id);
                    const detail = err instanceof Error ? err.message : String(err ?? "");
                    console.error("[Download] queueDownload failed:", d.id, detail);
                    setDownloads((prev) =>
                        prev.map((item) => {
                            if (item.id !== d.id) return item;
                            if (item.status !== "pending") return item;
                            return {
                                ...item,
                                status: "error",
                                speed: "",
                                errorReason: "fsError",
                                errorDetail: detail || undefined,
                            };
                        }),
                    );
                    nudgeQueue();
                }
            };
            void startDownload();
        }
    }, [downloadStatusKey, downloadsHydrated, isReady, downloadPath, queueTick, nudgeQueue]);

    // 4. Progress Listeners
    useEffect(() => {
        const unlisten = tauriEvents.onDownloadProgress((payload: any) => {
            const { id, progress, speedBytes } = payload;
            if (!id) return;
            const now = Date.now();
            const lastUpdate = lastUpdateByIdRef.current.get(id) ?? 0;

            if (progress < 100 && lastUpdate > 0 && now - lastUpdate < UI.DOWNLOAD_THROTTLE_MS) {
                return;
            }
            lastUpdateByIdRef.current.set(id, now);

            setDownloads((prev) =>
                prev.map((d) => {
                    if (d.id === id) {
                        if (d.status === "paused" || d.status === "canceled") return d;
                        const isComplete = progress >= 100;
                        const newProgress = typeof progress === "number" && Number.isFinite(progress)
                            ? parseFloat(progress.toFixed(1))
                            : 0;
                        const safeProgress = Math.max(d.progress || 0, newProgress);
                        return {
                            ...d,
                            progress: safeProgress,
                            status: isComplete ? "completed" : "downloading",
                            speed: formatSpeed(speedBytes),
                        };
                    }
                    return d;
                })
            );
        });
        return () => { unlisten.then(f => f()); };
    }, []);

    useEffect(() => {
        const unlisten = tauriEvents.onDownloadResult((payload: any) => {
            const { id, ok, status, path, size, reason, error } = payload || {};
            if (!id) return;
            // Only sent after a pause, cancel or clear, which already updated the
            // item. It can arrive after a quick resume, so it must not touch it.
            if (status === "aborted") return;

            inFlightIdsRef.current.delete(id);
            lastUpdateByIdRef.current.delete(id);

            const formattedSize = typeof size === "number" ? formatBytes(size) || undefined : undefined;
            const errorString = typeof error === "string" && error.trim() ? error.trim() : undefined;

            if (!ok) {
                console.error("[Download] failed:", { id, reason, error: errorString });
            }

            // If a signed VK link expired mid-download (or came from a stale cache),
            // automatically force-refresh the topic URL once and retry seamlessly.
            const isPossibleExpiry =
                !ok &&
                (reason === "vk_link_expired" || reason === "vk_deleted");
            const recentlyForceRefreshed =
                Date.now() - (refreshedAtRef.current.get(id) ?? 0) < RECENT_REFRESH_GRACE_MS;
            const currentItem = downloadsRef.current.find((item) => item.id === id);
            const canAutoRefresh =
                isPossibleExpiry &&
                Boolean(resolveDownloadUrlRef.current) &&
                !recentlyForceRefreshed &&
                !autoRefreshedIdsRef.current.has(id) &&
                currentItem &&
                currentItem.status !== "paused" &&
                currentItem.status !== "canceled";

            if (canAutoRefresh) {
                autoRefreshedIdsRef.current.add(id);
                forceRefreshIdsRef.current.add(id);
                setDownloads((prev) =>
                    prev.map((d) =>
                        d.id === id
                            ? {
                                ...d,
                                status: "pending",
                                speed: "0 MB/s",
                                errorReason: undefined,
                                errorDetail: undefined,
                            }
                            : d,
                    ),
                );
                nudgeQueue();
                return;
            }

            setDownloads((prev) =>
                prev.map((d) => {
                    if (d.id !== id) return d;
                    const next: DownloadItem = {
                        ...d,
                        ...(path ? { path } : {}),
                        ...(formattedSize ? { size: formattedSize } : {}),
                    };
                    if (ok) {
                        return {
                            ...next,
                            progress: 100,
                            status: "completed",
                            speed: "0 MB/s",
                            errorReason: undefined,
                            errorDetail: undefined,
                        };
                    }
                    if (next.status === "paused" || next.status === "canceled") return next;
                    const mappedReason = mapRustErrorReason(reason);
                    return {
                        ...next,
                        status: "error",
                        speed: mappedReason ? "" : "Erreur",
                        errorReason: mappedReason,
                        errorDetail: errorString,
                    };
                })
            );
            nudgeQueue();
        });
        return () => { unlisten.then(f => f()); };
    }, [nudgeQueue]);

    // 5. Persistence
    const lastPersistRef = useRef<number>(0);
    const lastPersistStatusKeyRef = useRef<string>("");
    const lastPersistedDownloadsRef = useRef<Map<string, DownloadItem>>(new Map());

    useEffect(() => {
        if (!downloadsHydrated) return;
        const now = Date.now();
        const downloadStatusKey = downloads.map((d) => `${d.id}:${d.status}:${d.progress}`).join("|");

        // Throttle persistence: save max once per second OR if status changed significantly
        if (now - lastPersistRef.current < 1000 && downloadStatusKey === lastPersistStatusKeyRef.current) {
            return;
        }

        lastPersistRef.current = now;
        lastPersistStatusKeyRef.current = downloadStatusKey;
        const persist = async () => {
            try {
                const currentMap = new Map(downloads.map((d) => [d.id, d]));
                const lastMap = lastPersistedDownloadsRef.current;
                const prefix = "vk_download_";
                const promises: Promise<void>[] = [];

                // 1. Handle Deletions
                for (const id of lastMap.keys()) {
                    if (!currentMap.has(id)) {
                        promises.push(idbDel(prefix + id));
                    }
                }

                // 2. Handle Updates/Additions
                for (const [id, item] of currentMap.entries()) {
                    if (lastMap.get(id) !== item) {
                        promises.push(idbSet(prefix + id, item));
                    }
                }

                if (promises.length > 0) {
                    await Promise.all(promises);
                    lastPersistedDownloadsRef.current = currentMap;
                }
            } catch { }
        };
        void persist();
    }, [downloads, downloadsHydrated]);

    // 6. Actions
    const pauseDownload = useCallback((id: string) => {
        enqueueAttemptsRef.current.delete(id);
        inFlightIdsRef.current.delete(id);
        stopInRust(id);
        setDownloads((prev) =>
            prev.map((d) => (d.id === id ? { ...d, status: "paused", speed: "0 MB/s" } : d))
        );
        nudgeQueue();
    }, [nudgeQueue, stopInRust]);

    const resumeDownload = useCallback((id: string) => {
        autoRefreshedIdsRef.current.delete(id);
        setDownloads((prev) =>
            prev.map((d) => (d.id === id ? { ...d, status: "pending", speed: "0 MB/s", errorReason: undefined, errorDetail: undefined } : d))
        );
        nudgeQueue();
    }, [nudgeQueue]);

    const cancelDownload = useCallback((id: string) => {
        enqueueAttemptsRef.current.delete(id);
        inFlightIdsRef.current.delete(id);
        stopInRust(id);
        setDownloads((prev) =>
            prev.map((d) =>
                d.id === id ? { ...d, status: "canceled", speed: "0 MB/s", progress: d.progress } : d
            )
        );
        nudgeQueue();
    }, [nudgeQueue, stopInRust]);

    const retryDownload = useCallback((id: string) => {
        const download = downloadsRef.current.find((d) => d.id === id);
        if (!download) return;
        forceRefreshIdsRef.current.add(id);
        autoRefreshedIdsRef.current.delete(id);
        setDownloads((prev) =>
            prev.map((d) =>
                d.id === id
                    ? {
                        ...d,
                        status: "pending",
                        progress: 0,
                        speed: "0 MB/s",
                        errorReason: undefined,
                        errorDetail: undefined,
                        createdAt: new Date().toISOString(),
                    }
                    : d
            )
        );
        nudgeQueue();
    }, [nudgeQueue]);

    const resetDownload = useCallback((id: string) => {
        const download = downloadsRef.current.find((d) => d.id === id);
        const target = download && getDownloadTarget(download, downloadPath);
        if (!download || !target) return;

        enqueueAttemptsRef.current.delete(id);
        inFlightIdsRef.current.delete(id);
        forceRefreshIdsRef.current.add(id);
        autoRefreshedIdsRef.current.delete(id);
        void tauriFs.resetDownload(id, target.directory, target.fileName)
            .then(() => {
                setDownloads((prev) =>
                    prev.map((d) =>
                        d.id === id
                            ? {
                                ...d,
                                status: "pending",
                                progress: 0,
                                speed: "0 MB/s",
                                errorReason: undefined,
                                errorDetail: undefined,
                                createdAt: new Date().toISOString(),
                            }
                            : d
                    )
                );
                nudgeQueue();
            })
            .catch(() => {
                setDownloads((prev) =>
                    prev.map((d) => d.id === id ? { ...d, status: "error", speed: "Erreur de réinitialisation" } : d)
                );
                nudgeQueue();
            });
    }, [downloadPath, nudgeQueue]);

    /** Take stopped items off the list. Files already on disk are kept. */
    const removeDownloads = useCallback((ids: string[]) => {
        const removed = new Set(ids);
        setDownloads((prev) =>
            prev.filter((d) => !removed.has(d.id) || (d.status !== "error" && d.status !== "canceled")),
        );
    }, []);

    const clearDownloads = useCallback(() => {
        tauriFs.clearDownloadQueue().catch(console.error);
        enqueueAttemptsRef.current.clear();
        inFlightIdsRef.current.clear();
        forceRefreshIdsRef.current.clear();
        autoRefreshedIdsRef.current.clear();
        refreshedAtRef.current.clear();
        lastUpdateByIdRef.current.clear();
        setDownloads([]);
    }, []);

    return {
        downloads,
        addDownload,
        pauseDownload,
        resumeDownload,
        cancelDownload,
        retryDownload,
        resetDownload,
        removeDownloads,
        clearDownloads,
    };
};
