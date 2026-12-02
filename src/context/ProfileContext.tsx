import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";

// Profils de lecture sur un même appareil. Le compte VK, les paramètres, le
// catalogue et la bibliothèque (fichiers téléchargés) restent communs ; chaque
// profil n'a en propre que ses positions de lecture.

export type Profile = { id: string; name: string };

export const MAIN_PROFILE_ID = "main";

const PROFILES_KEY = "vk_profiles";
const ACTIVE_PROFILE_KEY = "vk_active_profile";

/** Préfixe des clés de lecture : vide pour le principal, qui garde les clés d'avant les profils. */
const progressPrefix = (id: string) => (id === MAIN_PROFILE_ID ? "" : `profile_${id}_`);

const albumKey = (title: string) => title.replace(/\.(pdf|cbz|cbr)$/i, "").trim().toLowerCase();

/** Position par album (nom sans extension), commune à la Bibliothèque et aux Téléchargements. */
export const titleProgressKey = (profileId: string, title: string) =>
  `${progressPrefix(profileId)}progress_title_${albumKey(title)}`;

/**
 * Album fini ou non, coché par le lecteur : "1" (fini) ou "0" (coche enlevée).
 * Sans valeur, l'album est fini si la position est sur la dernière page.
 */
export const titleFinishedKey = (profileId: string, title: string) =>
  `${progressPrefix(profileId)}finished_title_${albumKey(title)}`;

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

type ProfileContextType = {
  isReady: boolean;
  profiles: Profile[];
  activeProfile: Profile;
  isMainProfile: boolean;
  switchProfile: (id: string) => Promise<void>;
  addProfile: (name: string) => Promise<Profile | null>;
  removeProfile: (id: string) => Promise<void>;
};

const ProfileContext = createContext<ProfileContextType | null>(null);

export const ProfileProvider: React.FC<{ children: React.ReactNode; mainName: string }> = ({ children, mainName }) => {
  const [isReady, setIsReady] = useState(false);
  const [subProfiles, setSubProfiles] = useState<Profile[]>([]);
  const [activeId, setActiveId] = useState(MAIN_PROFILE_ID);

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
    // Ses positions de lecture partent avec lui.
    try {
      const prefix = progressPrefix(id);
      const keys = (await AsyncStorage.getAllKeys()).filter((k) => k.startsWith(prefix));
      await AsyncStorage.multiRemove(keys);
    } catch { }
  }, [subProfiles, activeId]);

  const value = useMemo<ProfileContextType>(() => {
    const main: Profile = { id: MAIN_PROFILE_ID, name: mainName };
    const profiles = [main, ...subProfiles];
    return {
      isReady,
      profiles,
      activeProfile: profiles.find((p) => p.id === activeId) ?? main,
      isMainProfile: activeId === MAIN_PROFILE_ID,
      switchProfile, addProfile, removeProfile,
    };
  }, [isReady, subProfiles, activeId, mainName, switchProfile, addProfile, removeProfile]);

  return <ProfileContext.Provider value={value}>{children}</ProfileContext.Provider>;
};

export const useProfiles = () => {
  const ctx = useContext(ProfileContext);
  if (!ctx) throw new Error("useProfiles must be used within ProfileProvider");
  return ctx;
};
