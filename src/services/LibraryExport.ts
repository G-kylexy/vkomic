import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";

import { listFiles } from "./FolderService";
import { nativeDownload } from "./NativeDownload";
import { albumFinishedKey, albumProgressKey, readingState } from "../context/ProfileContext";
import { albumKey, pathSegments, READABLE_EXT } from "./albumKey";
import type { DownloadItem, VkNode } from "../types";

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
/** folder : nom de la série, qui est aussi celui du dossier où ses albums sont téléchargés. */
type Section = { path: string; folder: string; albums: CatalogAlbum[] };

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
          folder: n.title,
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
  summary: string;         // "{count} albums au catalogue, {local} sur l'appareil, {read} lus, {dead} refusés par VK"
  pageProgress: string;    // "Page {page}/{total}"
  dialogTitle: string;
  onTablet: string;        // "sur l'appareil"
  linkDeleted: string;     // "Supprimé sur VK"
  linkUnavailable: string; // "Indisponible sur VK"
  offCatalog: string;      // "Sur l'appareil, hors catalogue ({count})"
};

/**
 * Écrit dans un .txt tout le catalogue VK connu, série par série : coche « lu »
 * et page en cours du profil, albums présents sur l'appareil, albums que VK a refusés
 * au téléchargement (aucune requête n'est faite pour le savoir). Les fichiers de
 * l'appareil absents du catalogue sont listés à la fin. Ouvre ensuite le partage. Renvoie le nombre d'albums listés
 * (0 : rien à exporter, aucun fichier écrit).
 */
export const exportLibraryList = async (
  catalog: VkNode[] | null,
  rootUri: string | null,
  profile: { id: string; name: string },
  downloads: DownloadItem[],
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

  // Un fichier se reconnaît à son dossier et à son nom, comme ses positions de lecture.
  // Ceux posés à la racine (téléchargements d'avant les dossiers par série) n'ont que
  // leur nom : il ne compte que si une seule série du catalogue le porte.
  const rootSegments = pathSegments(rootUri ?? "");
  const rootFolder = rootSegments[rootSegments.length - 1] ?? "";
  const localKey = (a: Album) => {
    const segments = a.path.split("/");
    return albumKey(segments[segments.length - 2] ?? rootFolder, a.name);
  };
  const localKeys = new Set(local.map(localKey));
  const rootFiles = new Map(local.filter((a) => !a.path.includes("/")).map((a) => [albumKey("", a.name), localKey(a)]));
  const titleCount = new Map<string, number>();
  for (const s of sections) for (const a of s.albums) {
    const name = albumKey("", a.title);
    titleCount.set(name, (titleCount.get(name) ?? 0) + 1);
  }
  const catalogKey = (section: Section, album: CatalogAlbum) => {
    const key = albumKey(section.folder, album.title);
    const name = albumKey("", album.title);
    return localKeys.has(key) || titleCount.get(name) !== 1 ? key : rootFiles.get(name) ?? key;
  };

  // A dropped connection or a full disk says nothing about the file on VK.
  const vkRefusals: DownloadItem["errorReason"][] = ["vkUnavailable", "vkDeleted", "vkRefused"];
  const refused = new Map<string, NonNullable<DownloadItem["errorReason"]>>();
  for (const d of downloads) {
    if (d.status === "error" && d.errorReason && vkRefusals.includes(d.errorReason) && d.vkOwnerId && d.vkDocId) {
      refused.set(`${d.vkOwnerId}_${d.vkDocId}`, d.errorReason);
    }
  }

  const keys = [...new Set([...sections.flatMap((s) => s.albums.map((a) => catalogKey(s, a))), ...localKeys])];
  const saved = new Map(await AsyncStorage.multiGet(keys.flatMap((key) => [
    albumProgressKey(profile.id, key),
    albumFinishedKey(profile.id, key),
  ])));
  let read = 0;
  const readMark = (key: string) => {
    const { progress, finished } = readingState(
      saved.get(albumProgressKey(profile.id, key)),
      saved.get(albumFinishedKey(profile.id, key)),
    );
    if (finished) read++;
    const page = !finished && progress
      ? ` (${labels.pageProgress.replace("{page}", String(progress.page + 1)).replace("{total}", progress.total ? String(progress.total) : "?")})`
      : "";
    return { box: finished ? "[x]" : "[ ]", page };
  };

  const inCatalog = new Set<string>();
  let onDevice = 0;
  let dead = 0;
  const lines: string[] = [];
  for (const section of sections) {
    lines.push("", `== ${section.path} ==`);
    for (const album of section.albums) {
      const key = catalogKey(section, album);
      const { box, page } = readMark(key);
      inCatalog.add(key);
      const tags: string[] = [];
      if (localKeys.has(key)) {
        onDevice++;
        tags.push(labels.onTablet);
      }
      const refusal = refused.get(album.docKey);
      if (refusal) {
        dead++;
        tags.push(refusal === "vkDeleted" ? labels.linkDeleted : labels.linkUnavailable);
      }
      lines.push(`${box} ${album.title}${page}${tags.length ? ` [${tags.join(", ")}]` : ""}`);
    }
  }

  const offCatalog = local
    .filter((a) => !inCatalog.has(localKey(a)))
    .map((a) => {
      const { box, page } = readMark(localKey(a));
      return `${box} ${a.path}${page}`;
    });
  if (offCatalog.length > 0) {
    lines.push("", `== ${labels.offCatalog.replace("{count}", String(offCatalog.length))} ==`, ...offCatalog);
  }

  const date = new Date();
  const text = [
    `VKomic · ${labels.header.replace("{profile}", profile.name).replace("{date}", date.toLocaleDateString())}`,
    labels.summary
      .replace("{count}", String(catalogCount))
      .replace("{local}", String(onDevice))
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
