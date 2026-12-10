import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";

import { listFiles } from "./FolderService";
import { nativeDownload } from "./NativeDownload";
import { parseProgress, titleFinishedKey, titleProgressKey } from "../context/ProfileContext";
import { albumKey, loadLinkChecks, LinkStatus } from "./LinkChecker";
import type { VkNode } from "../types";

const READABLE_EXT = /\.(pdf|cbz|cbr)$/i;

type Album = { path: string; name: string };

/** Tous les albums sous le dossier, sous-dossiers compris, avec leur chemin relatif. */
const collectAlbums = async (folderUri: string, prefix: string, out: Album[]) => {
  if (folderUri.startsWith("content://") && prefix === "") {
    // Android : tout le dossier en un appel natif (sinon un aller-retour par dossier).
    const all = await nativeDownload.listSafTree(folderUri);
    if (all) {
      for (const f of all) if (READABLE_EXT.test(f.name)) out.push(f);
      return;
    }
  }
  if (folderUri.startsWith("content://")) {
    for (const f of await listFiles(folderUri)) {
      if (f.isDirectory) await collectAlbums(f.uri, `${prefix}${f.name}/`, out);
      else if (READABLE_EXT.test(f.name)) out.push({ path: `${prefix}${f.name}`, name: f.name });
    }
    return;
  }
  const base = folderUri.startsWith("file://") ? folderUri : `file://${folderUri}`;
  const dir = base.endsWith("/") ? base : `${base}/`;
  for (const name of await FileSystem.readDirectoryAsync(dir)) {
    const info = await FileSystem.getInfoAsync(`${dir}${name}`).catch(() => null);
    if (info?.exists && info.isDirectory) await collectAlbums(`${dir}${name}/`, `${prefix}${name}/`, out);
    else if (READABLE_EXT.test(name)) out.push({ path: `${prefix}${name}`, name });
  }
};

type CatalogAlbum = { title: string; docKey: string };
type Section = { path: string; albums: CatalogAlbum[] };

/**
 * Le catalogue VK en mémoire, série par série (les séries pas encore lues sur VK
 * ont été chargées juste avant l'export ; une série restée inconnue est omise).
 */
const collectCatalog = (nodes: VkNode[] | null): Section[] => {
  const sections: Section[] = [];
  const seen = new Set<string>();
  const walk = (list: VkNode[], parents: string[]) => {
    for (const n of list) {
      if (n.type === "file" || seen.has(n.id)) continue;
      seen.add(n.id);
      const path = [...parents, n.title];
      const files = (n.children || []).filter((c) => c.type === "file");
      if (files.length > 0) {
        sections.push({
          path: path.join(" / "),
          albums: files.map((f) => ({
            title: f.title,
            docKey: f.vkOwnerId && f.vkDocId ? `${f.vkOwnerId}_${f.vkDocId}` : f.id,
          })),
        });
      }
      const folders = (n.children || []).filter((c) => c.type !== "file");
      if (folders.length > 0) walk(folders, path);
    }
  };
  walk(nodes || [], []);
  return sections;
};

export type ExportLabels = {
  header: string;          // "Bibliothèque de {profile} · {date}"
  summary: string;         // "{count} albums au catalogue, {local} sur la tablette, {read} lus, {dead} liens morts"
  pageProgress: string;    // "Page {page}/{total}"
  dialogTitle: string;
  onTablet: string;        // "sur la tablette"
  linkDeleted: string;     // "Supprimé sur VK"
  linkUnavailable: string; // "Indisponible sur VK"
  offCatalog: string;      // "Sur la tablette, hors catalogue ({count})"
};

/**
 * Écrit dans un .txt tout le catalogue VK connu, série par série : coche « lu »
 * et page en cours du profil, albums présents sur la tablette, liens morts trouvés
 * par le test des liens. Les fichiers de la tablette absents du catalogue sont
 * listés à la fin. Ouvre ensuite le partage. Renvoie le nombre d'albums listés
 * (0 : rien à exporter, aucun fichier écrit).
 */
export const exportLibraryList = async (
  catalog: VkNode[] | null,
  rootUri: string | null,
  profile: { id: string; name: string },
  labels: ExportLabels,
): Promise<number> => {
  const sections = collectCatalog(catalog);
  const local: Album[] = [];
  if (rootUri) await collectAlbums(rootUri, "", local).catch((e) => console.warn("Lecture du dossier local", e));
  const catalogCount = sections.reduce((sum, s) => sum + s.albums.length, 0);
  if (catalogCount === 0 && local.length === 0) return 0;

  const byPath = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
  sections.sort((a, b) => byPath(a.path, b.path));
  local.sort((a, b) => byPath(a.path, b.path));

  // Les fichiers téléchargés portent le titre VK (caractères interdits remplacés).
  const localKeys = new Set(local.map((a) => albumKey(a.name)));
  const inCatalog = new Set<string>();
  const checks = await loadLinkChecks();

  const titles = [
    ...sections.flatMap((s) => s.albums.map((a) => a.title)),
    ...local.map((a) => a.name),
  ];
  const pairs = await AsyncStorage.multiGet(titles.flatMap((title) => [
    titleProgressKey(profile.id, title),
    titleFinishedKey(profile.id, title),
  ]));
  let pairIndex = 0;
  let read = 0;
  const readMark = (countIt = true) => {
    const progress = parseProgress(pairs[pairIndex * 2][1]);
    const mark = pairs[pairIndex * 2 + 1][1];
    pairIndex++;
    const atLastPage = !!progress?.total && progress.page >= progress.total - 1;
    const finished = mark === "1" || (mark !== "0" && atLastPage);
    if (finished && countIt) read++;
    const page = !finished && progress
      ? ` (${labels.pageProgress.replace("{page}", String(progress.page + 1)).replace("{total}", progress.total ? String(progress.total) : "?")})`
      : "";
    return { box: finished ? "[x]" : "[ ]", page };
  };
  const statusLabel = (status: LinkStatus) => status === "deleted" ? labels.linkDeleted : labels.linkUnavailable;

  let onTablet = 0;
  let dead = 0;
  const lines: string[] = [];
  for (const section of sections) {
    lines.push("", `== ${section.path} ==`);
    for (const album of section.albums) {
      const { box, page } = readMark();
      const key = albumKey(album.title);
      inCatalog.add(key);
      const tags: string[] = [];
      if (localKeys.has(key)) {
        onTablet++;
        tags.push(labels.onTablet);
      }
      const status = checks[album.docKey]?.status;
      if (status === "deleted" || status === "unavailable") {
        dead++;
        tags.push(statusLabel(status));
      }
      lines.push(`${box} ${album.title}${page}${tags.length ? ` [${tags.join(", ")}]` : ""}`);
    }
  }

  const offCatalog: string[] = [];
  for (const album of local) {
    // Un album aussi au catalogue y a déjà été compté.
    const off = !inCatalog.has(albumKey(album.name));
    const { box, page } = readMark(off);
    if (off) offCatalog.push(`${box} ${album.path}${page}`);
  }
  if (offCatalog.length > 0) {
    lines.push("", `== ${labels.offCatalog.replace("{count}", String(offCatalog.length))} ==`, ...offCatalog);
  }

  const date = new Date();
  const text = [
    `VKomic · ${labels.header.replace("{profile}", profile.name).replace("{date}", date.toLocaleDateString())}`,
    labels.summary
      .replace("{count}", String(catalogCount))
      .replace("{local}", String(onTablet))
      .replace("{read}", String(read))
      .replace("{dead}", String(dead)),
    ...lines,
    "",
  ].join("\n");

  const stamp = date.toISOString().slice(0, 10);
  const safeProfile = profile.name.replace(/[\/:*?"<>|\s]+/g, "_");
  const fileUri = `${FileSystem.cacheDirectory}vkomic-${safeProfile}-${stamp}.txt`;
  await FileSystem.writeAsStringAsync(fileUri, text, { encoding: FileSystem.EncodingType.UTF8 });
  await Sharing.shareAsync(fileUri, { mimeType: "text/plain", UTI: "public.plain-text", dialogTitle: labels.dialogTitle });
  return catalogCount + offCatalog.length;
};
