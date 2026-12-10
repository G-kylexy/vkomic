import AsyncStorage from "@react-native-async-storage/async-storage";

import type { VkNode } from "../types";

/**
 * Test des liens VK des albums du catalogue : une requête sur les premiers octets
 * du fichier, comme le ferait un téléchargement. Les résultats restent en cache
 * pour que l'export de la liste puisse signaler les albums dont le lien est mort.
 */

export type LinkStatus = "ok" | "deleted" | "unavailable" | "error";
type CheckResult = LinkStatus | "throttled";
export type LinkCheck = { status: LinkStatus; at: number; title: string; path: string };
export type LinkChecks = Record<string, LinkCheck>;

const STORAGE_KEY = "vk_link_checks_v1";
const TIMEOUT_MS = 15000;
// Prudence anti-ban : un lien à la fois, ~1,5 s entre deux, arrêt au premier signe de limitation.
const PAUSE_MS = 1200;
const PAUSE_JITTER_MS = 600;
const MAX_FAILURES_IN_A_ROW = 5;
/** Un lien testé depuis moins longtemps n'est pas retesté (sauf s'il n'avait pas répondu). */
export const RECHECK_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

const HEADERS = {
  "User-Agent": "Vkomic/1.4.2 (+https://github.com/G-kylexy/vkomic)",
  Accept: "*/*",
  "Accept-Encoding": "identity",
  Range: "bytes=0-1023",
};

export type CatalogFile = { key: string; url: string; title: string; path: string };

/** Tous les fichiers VK connus du catalogue (séries déjà chargées), avec leur chemin. */
export const collectCatalogFiles = (nodes: VkNode[] | null): CatalogFile[] => {
  const out: CatalogFile[] = [];
  const seen = new Set<string>();
  const walk = (list: VkNode[], parents: string[]) => {
    for (const n of list) {
      if (n.type === "file") {
        if (!n.url) continue;
        const key = n.vkOwnerId && n.vkDocId ? `${n.vkOwnerId}_${n.vkDocId}` : n.id;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ key, url: n.url, title: n.title, path: parents.join(" / ") });
      } else if (n.children?.length) {
        walk(n.children, [...parents, n.title]);
      }
    }
  };
  walk(nodes || [], []);
  return out;
};

const looksLikeHtml = (text: string) => {
  const sample = text.replace(/^﻿/, "").trimStart().toLowerCase();
  return sample.startsWith("<!doctype html") || sample.startsWith("<html") ||
    sample.startsWith("<head") || sample.startsWith("<body");
};

/** Même verdict que le téléchargement natif : 5xx = indisponible, page HTML = supprimé. */
export const checkVkLink = async (url: string): Promise<CheckResult> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { method: "GET", headers: HEADERS, signal: controller.signal });
    if (res.status === 429) return "throttled";
    if (res.status >= 500) return "unavailable";
    if (res.status === 404 || res.status === 410) return "deleted";
    if (!res.ok) return "error";
    const type = (res.headers.get("content-type") || "").toLowerCase();
    if (type.includes("text/html") || type.includes("application/xhtml")) return "deleted";
    // Range respecté : 1 Ko à lire, on vérifie qu'il ne s'agit pas d'une page déguisée.
    // Sinon on ne lit pas le corps (ce serait tout l'album).
    if (res.status === 206 && (type.startsWith("text/") || !type)) {
      return looksLikeHtml(await res.text()) ? "deleted" : "ok";
    }
    return "ok";
  } catch {
    return "error";
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
};

export const loadLinkChecks = async (): Promise<LinkChecks> => {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
};

/**
 * tested : liens testés cette fois ; skipped : testés récemment, gardés tels quels.
 * Les compteurs portent sur tous. stoppedByVk : VK a limité ou refusé plusieurs fois de suite, test arrêté.
 */
export type LinkCheckSummary = {
  tested: number; skipped: number; deleted: number; unavailable: number; errors: number; stoppedByVk: boolean;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Teste les fichiers donnés un par un, en espaçant les requêtes. onProgress(fait, total) après chaque lien ;
 * isCancelled() arrête la boucle (les résultats déjà obtenus sont gardés).
 */
export const checkCatalogLinks = async (
  files: CatalogFile[],
  onProgress: (done: number, total: number) => void,
  isCancelled: () => boolean,
): Promise<LinkCheckSummary> => {
  const checks = await loadLinkChecks();
  const now = Date.now();
  const todo = files.filter((f) => {
    const c = checks[f.key];
    return !c || c.status === "error" || now - c.at >= RECHECK_AFTER_MS;
  });
  const summary: LinkCheckSummary = {
    tested: 0, skipped: files.length - todo.length, deleted: 0, unavailable: 0, errors: 0, stoppedByVk: false,
  };
  let failingKeys: string[] = [];

  onProgress(0, todo.length);
  for (const file of todo) {
    if (isCancelled()) break;
    if (summary.tested > 0) await sleep(PAUSE_MS + Math.random() * PAUSE_JITTER_MS);
    const result = await checkVkLink(file.url);
    if (result === "throttled") {
      summary.stoppedByVk = true;
      break;
    }
    // « Supprimé » est une vraie réponse de VK ; erreurs et 5xx en série font penser à une limitation.
    failingKeys = result === "unavailable" || result === "error" ? [...failingKeys, file.key] : [];
    checks[file.key] = { status: result, at: Date.now(), title: file.title, path: file.path };
    summary.tested++;
    onProgress(summary.tested, todo.length);
    if (summary.tested % 25 === 0) await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(checks)).catch(() => { });
    if (failingKeys.length >= MAX_FAILURES_IN_A_ROW) {
      // Sans doute une limitation et pas des liens morts : on les retestera la prochaine fois.
      for (const key of failingKeys) checks[key].status = "error";
      summary.stoppedByVk = true;
      break;
    }
  }
  await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(checks)).catch(() => { });
  for (const f of files) {
    const status = checks[f.key]?.status;
    if (status === "deleted") summary.deleted++;
    else if (status === "unavailable") summary.unavailable++;
    else if (status === "error") summary.errors++;
  }
  return summary;
};

/** Nom de fichier tel que le téléchargement l'écrit, sans extension, pour rapprocher les albums locaux. */
export const albumKey = (name: string) =>
  name
    .replace(/\.(pdf|cbz|cbr|zip|rar)$/i, "")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120)
    .toLowerCase();
