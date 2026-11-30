import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";

// Profils de lecture sur un même appareil. Le compte VK, les paramètres, le
// catalogue et les fichiers téléchargés restent communs (ceux du profil
// principal) ; chaque profil a sa propre bibliothèque et ses positions de lecture.

export type Profile = { id: string; name: string };

export const MAIN_PROFILE_ID = "main";

const PROFILES_KEY = "vk_profiles";
const ACTIVE_PROFILE_KEY = "vk_active_profile";
const libraryKey = (id: string) => `vk_profile_library_${id}`;

/** Préfixe des clés de lecture : vide pour le principal, qui garde les clés d'avant les profils. */
const progressPrefix = (id: string) => (id === MAIN_PROFILE_ID ? "" : `profile_${id}_`);

/** Position par album (nom sans extension), commune à la Bibliothèque et aux Téléchargements. */
export const titleProgressKey = (profileId: string, title: string) =>
  `${progressPrefix(profileId)}progress_title_${title.replace(/\.(pdf|cbz|cbr)$/i, "").trim().toLowerCase()}`;

export const uriProgressKey = (profileId: string, uri: string) =>
  `${progressPrefix(profileId)}progress_${uri}`;

/** Valeur enregistrée : "page" (anciennes versions) ou "page/total", page comptée depuis 0. */
export const parseProgress = (raw: string | null | undefined): { page: number; total: number | null } | null => {
  if (!raw) return null;
  const [pageRaw, totalRaw] = raw.split("/");
  const page = parseInt(pageRaw, 10);
  if (isNaN(page)) return null;
  const total = totalRaw ? parseInt(totalRaw, 10) : NaN;
  return { page, total: isNaN(total) ? null : total };
};

const readLibrary = async (id: string): Promise<Set<string>> => {
  try {
    const raw = await AsyncStorage.getItem(libraryKey(id));
    return new Set<string>(raw ? JSON.parse(raw) : []);
  } catch {
    return new Set<string>();
  }
};

type ProfileContextType = {
  isReady: boolean;
  profiles: Profile[];
  activeProfile: Profile;
  isMainProfile: boolean;
  switchProfile: (id: string) => Promise<void>;
  addProfile: (name: string) => Promise<Profile | null>;
  removeProfile: (id: string) => Promise<void>;
  /** Entrées de premier niveau du dossier (dossier d'une BD ou fichier seul) du profil actif. */
  library: Set<string>;
  addToLibrary: (entryName: string) => void;
  removeFromLibrary: (entryName: string) => void;
};

const ProfileContext = createContext<ProfileContextType | null>(null);

export const ProfileProvider: React.FC<{ children: React.ReactNode; mainName: string }> = ({ children, mainName }) => {
  const [isReady, setIsReady] = useState(false);
  const [subProfiles, setSubProfiles] = useState<Profile[]>([]);
  const [activeId, setActiveId] = useState(MAIN_PROFILE_ID);
  const [library, setLibrary] = useState<Set<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [profilesRaw, activeRaw] = await AsyncStorage.multiGet([PROFILES_KEY, ACTIVE_PROFILE_KEY])
          .then((pairs) => pairs.map(([, v]) => v));
        const parsed: Profile[] = profilesRaw ? JSON.parse(profilesRaw) : [];
        if (cancelled) return;
        setSubProfiles(parsed);
        if (activeRaw && parsed.some((p) => p.id === activeRaw)) setActiveId(activeRaw);
      } catch { }
      if (!cancelled) setIsReady(true);
    })();
    return () => { cancelled = true; };
  }, []);

  // Bibliothèque du profil actif. Lectures et écritures passent par une file : une
  // BD ajoutée avant la fin du chargement ne doit pas écraser la liste enregistrée.
  const libraryQueueRef = useRef<Promise<void>>(Promise.resolve());
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;

  useEffect(() => {
    setLibrary(new Set());
    const id = activeId;
    libraryQueueRef.current = libraryQueueRef.current.then(async () => {
      const stored = await readLibrary(id);
      if (activeIdRef.current === id) setLibrary(stored);
    });
  }, [activeId]);

  const saveProfiles = (next: Profile[]) => {
    setSubProfiles(next);
    AsyncStorage.setItem(PROFILES_KEY, JSON.stringify(next)).catch(() => { });
  };

  const switchProfile = useCallback(async (id: string) => {
    const target = id === MAIN_PROFILE_ID || subProfiles.some((p) => p.id === id) ? id : MAIN_PROFILE_ID;
    setActiveId(target);
    await AsyncStorage.setItem(ACTIVE_PROFILE_KEY, target).catch(() => { });
  }, [subProfiles]);

  const addProfile = useCallback(async (name: string) => {
    const clean = name.trim().slice(0, 30);
    if (!clean) return null;
    const profile: Profile = { id: `p${Date.now().toString(36)}`, name: clean };
    saveProfiles([...subProfiles, profile]);
    return profile;
  }, [subProfiles]);

  const removeProfile = useCallback(async (id: string) => {
    if (id === MAIN_PROFILE_ID) return;
    saveProfiles(subProfiles.filter((p) => p.id !== id));
    if (activeId === id) {
      setActiveId(MAIN_PROFILE_ID);
      AsyncStorage.setItem(ACTIVE_PROFILE_KEY, MAIN_PROFILE_ID).catch(() => { });
    }
    // Sa bibliothèque et ses positions de lecture partent avec lui.
    try {
      const prefix = progressPrefix(id);
      const keys = (await AsyncStorage.getAllKeys()).filter((k) => k.startsWith(prefix));
      await AsyncStorage.multiRemove([...keys, libraryKey(id)]);
    } catch { }
  }, [subProfiles, activeId]);

  const updateLibrary = useCallback((change: (set: Set<string>) => void) => {
    const id = activeId;
    libraryQueueRef.current = libraryQueueRef.current.then(async () => {
      const next = await readLibrary(id);
      change(next);
      await AsyncStorage.setItem(libraryKey(id), JSON.stringify([...next])).catch(() => { });
      if (activeIdRef.current === id) setLibrary(next);
    });
  }, [activeId]);

  const addToLibrary = useCallback((entryName: string) => {
    if (!entryName) return;
    updateLibrary((set) => set.add(entryName));
  }, [updateLibrary]);

  const removeFromLibrary = useCallback((entryName: string) => {
    updateLibrary((set) => set.delete(entryName));
  }, [updateLibrary]);

  const value = useMemo<ProfileContextType>(() => {
    const main: Profile = { id: MAIN_PROFILE_ID, name: mainName };
    const profiles = [main, ...subProfiles];
    return {
      isReady,
      profiles,
      activeProfile: profiles.find((p) => p.id === activeId) ?? main,
      isMainProfile: activeId === MAIN_PROFILE_ID,
      switchProfile, addProfile, removeProfile,
      library, addToLibrary, removeFromLibrary,
    };
  }, [isReady, subProfiles, activeId, mainName, library, switchProfile, addProfile, removeProfile, addToLibrary, removeFromLibrary]);

  return <ProfileContext.Provider value={value}>{children}</ProfileContext.Provider>;
};

export const useProfiles = () => {
  const ctx = useContext(ProfileContext);
  if (!ctx) throw new Error("useProfiles must be used within ProfileProvider");
  return ctx;
};
