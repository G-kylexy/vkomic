/**
 * Identité d'un album pour ses positions de lecture : son dossier et son nom de
 * fichier. Le nom seul ne suffit pas : « Tome 01.pdf » existe dans des dizaines de
 * séries. Sans dépendance à React Native, pour être testé sur un ordinateur.
 */

/** Albums que la liseuse de l'application ouvre. */
export const READABLE_EXT = /\.(pdf|cbz|cbr)$/i;

/** Même nettoyage que les noms écrits par le téléchargement (safeFilename). */
const cleanName = (name: string) =>
  name.replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, " ").trim().slice(0, 120).trim().toLowerCase();

const cleanFolder = (name: string) => cleanName(name).replace(/^[\s.]+|[\s.]+$/g, "");

export const albumKey = (folder: string, name: string) =>
  `${cleanFolder(folder)}/${cleanName(name.replace(READABLE_EXT, ""))}`;

const decode = (value: string) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value; // Un vrai « % » dans un nom de fichier.
  }
};

/**
 * Parties du chemin d'un fichier ou d'un dossier : chemin brut, file:// ou document
 * SAF (content://…/document/primary%3ABD%2FZelda%2FTome%2001.pdf).
 */
export const pathSegments = (uri: string): string[] => {
  let path = uri;
  if (uri.startsWith("content://")) {
    const id = uri.split("/document/")[1] ?? uri.split("/tree/")[1] ?? "";
    path = decode(id).replace(/^[^/:]+:/, "");
  } else if (uri.startsWith("file://")) {
    path = decode(uri.slice("file://".length));
  }
  return path.split("/").filter(Boolean);
};

/** Clé d'un fichier : la même depuis la Bibliothèque, les Téléchargements et l'accueil. */
export const albumKeyFromUri = (uri: string): string => {
  const segments = pathSegments(uri);
  const name = segments[segments.length - 1] ?? "";
  // Certains fournisseurs ne donnent qu'un numéro : seule l'URI identifie alors l'album.
  if (!READABLE_EXT.test(name)) return `uri:${uri}`;
  return albumKey(segments[segments.length - 2] ?? "", name);
};
