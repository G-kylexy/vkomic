import React, { useRef, useState } from "react";
import Constants from "expo-constants";
import {
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  Pressable,
  Alert,
  Platform,
  ActivityIndicator,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";

import { Section } from "../components/Section";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { useVk } from "../context/VkContext";
import { useVkSignIn } from "../hooks/useVkSignIn";
import { useAppData } from "../context/AppDataContext";
import { useProfiles, Profile } from "../context/ProfileContext";
import { getT, Language } from "../i18n";
import { radius, spacing, tabAccents } from "../theme";
import { requestFolderPermission, getFolderDisplayName } from "../services/FolderService";
import { exportLibraryList } from "../services/LibraryExport";
import { checkCatalogLinks, collectCatalogFiles } from "../services/LinkChecker";

// Écran Paramètres (mobile).
export const SettingsScreen: React.FC = () => {
  const {
    token,
    groupId,
    setGroupId,
    topicId,
    setTopicId,
    language,
    setLanguage,
    autoSync,
    setAutoSync,
    downloadPath,
    setDownloadPath,
    activePalette: palette,
    logout,
  } = useVk();

  const { resetLibrary, clearCache, getDownloadDirUri, loadMissingSeriesFiles } = useAppData();
  const { profiles, activeProfile, switchProfile, addProfile, removeProfile } = useProfiles();
  const [newProfileName, setNewProfileName] = useState("");
  const [profileToDelete, setProfileToDelete] = useState<Profile | null>(null);

  const handleAddProfile = async () => {
    const created = await addProfile(newProfileName);
    if (created) setNewProfileName("");
  };

  const t = getT(language);
  const accent = tabAccents.settings;

  // États locaux pour tous les paramètres modifiables
  const [localGroupId, setLocalGroupId] = useState(groupId);
  const [localTopicId, setLocalTopicId] = useState(topicId);
  const [saved, setSaved] = useState(false);

  // États pour les dialogues de confirmation
  const [folderDialog, setFolderDialog] = useState<{ visible: boolean; folderName: string; folderUri: string }>({
    visible: false,
    folderName: "",
    folderUri: "",
  });
  const [resetDialog, setResetDialog] = useState(false);

  // Vérifier si quelque chose a changé
  const hasChanges = localGroupId !== groupId || localTopicId !== topicId;

  const handleSaveAll = async () => {
    if (localGroupId !== groupId) {
      void setGroupId(localGroupId);
      void clearCache();
    }
    if (localTopicId !== topicId) {
      void setTopicId(localTopicId);
      void clearCache();
    }

    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  };

  const resetGroupArgsLocal = () => {
    setLocalGroupId("203785966");
    setLocalTopicId("47515406");
  };

  const { signIn, isSigningIn } = useVkSignIn();


  const setLang = (next: Language) => {
    void setLanguage(next);
  };

  const handlePickFolder = async () => {
    try {
      const folder = await requestFolderPermission();
      if (folder) {
        // Ouvrir le dialogue de confirmation
        setFolderDialog({
          visible: true,
          folderName: getFolderDisplayName(folder.uri),
          folderUri: folder.uri,
        });
      }
    } catch (error) {
      console.error("Error picking folder:", error);
      Alert.alert(t.common.error, t.settings.folderPickError);
    }
  };

  const confirmFolderChange = async () => {
    if (folderDialog.folderUri) {
      await setDownloadPath(folderDialog.folderUri);
    }
    setFolderDialog({ visible: false, folderName: "", folderUri: "" });
  };

  // null : pas d'export en cours ; total 0 : écriture du fichier ; sinon lecture des séries.
  const [exportProgress, setExportProgress] = useState<{ done: number; total: number } | null>(null);
  const isExporting = exportProgress !== null;
  const handleExportList = async () => {
    if (isExporting) return;
    const root = getDownloadDirUri();
    setExportProgress({ done: 0, total: 0 });
    try {
      // Séries dont on ne connaît pas encore les albums : lues une fois sur VK, puis gardées.
      const tree = await loadMissingSeriesFiles(
        (done, total) => setExportProgress({ done, total: done < total ? total : 0 }),
        () => false,
      );
      const count = await exportLibraryList(tree, root, activeProfile, {
        header: t.settings.exportListHeader,
        summary: t.settings.exportListSummary,
        pageProgress: t.profiles.pageProgress,
        dialogTitle: t.settings.exportList,
        onTablet: t.settings.exportOnTablet,
        linkDeleted: t.downloads.labelVkDeleted,
        linkUnavailable: t.downloads.labelVkUnavailable,
        offCatalog: t.settings.exportOffCatalog,
      });
      if (count === 0) Alert.alert(t.common.info, t.settings.exportListEmpty);
    } catch (e) {
      console.error("Export de la liste impossible", e);
      Alert.alert(t.common.error, t.settings.exportListError);
    } finally {
      setExportProgress(null);
    }
  };

  const [linkProgress, setLinkProgress] = useState<{ step: "series" | "links"; done: number; total: number } | null>(null);
  const linkCancelRef = useRef(false);
  const handleCheckLinks = async () => {
    if (linkProgress) {
      linkCancelRef.current = true;
      return;
    }
    linkCancelRef.current = false;
    setLinkProgress({ step: "series", done: 0, total: 0 });
    try {
      // 1. Fichiers des séries pas encore lues (la synchro de démarrage ne les a pas tous).
      const tree = await loadMissingSeriesFiles(
        (done, total) => setLinkProgress({ step: "series", done, total }),
        () => linkCancelRef.current,
      );
      if (linkCancelRef.current) return;
      const files = collectCatalogFiles(tree);
      if (files.length === 0) {
        Alert.alert(t.common.info, t.settings.checkLinksEmpty);
        return;
      }
      // 2. Les liens eux-mêmes, un par un ; ceux testés récemment sont sautés.
      const r = await checkCatalogLinks(
        files,
        (done, total) => setLinkProgress({ step: "links", done, total }),
        () => linkCancelRef.current,
      );
      const message = t.settings.checkLinksResult
        .replace("{tested}", String(r.tested))
        .replace("{skipped}", String(r.skipped))
        .replace("{deleted}", String(r.deleted))
        .replace("{unavailable}", String(r.unavailable))
        .replace("{errors}", String(r.errors));
      Alert.alert(t.settings.checkLinks, r.stoppedByVk ? `${t.settings.checkLinksStopped}\n\n${message}` : message);
    } catch (e) {
      console.error("Test des liens impossible", e);
      Alert.alert(t.common.error, String(e));
    } finally {
      setLinkProgress(null);
    }
  };

  const handleResetDatabase = () => {
    setResetDialog(true);
  };

  const confirmResetDatabase = async () => {
    await clearCache();
    await resetLibrary();
    setResetDialog(false);
  };



  return (
    <View style={[styles.container, { backgroundColor: palette.background }]}>
      <LinearGradient
        colors={accent.gradientBright}
        start={{ x: 0, y: 0 }}
        end={{ x: 1, y: 1 }}
        style={styles.headerGradient}
      >
        <View style={styles.headerTop}>
          <View>
            <Text style={[styles.headerTitle, { color: palette.text }]}>{t.nav.settings || "Paramètres"}</Text>
            <Text style={[styles.headerSubtitle, { color: palette.muted }]}>{t.settings.headerSubtitle}</Text>
          </View>
          <View style={[styles.headerIcon, { backgroundColor: `${accent.accent}20`, borderColor: `${accent.accent}40` }]}>
            <Ionicons name="settings" size={22} color={accent.accentBright} />
          </View>
        </View>
      </LinearGradient>
      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
      >
        <Section title={t.settings.connectionTitle}>
          {/* OAuth Login Button */}
          {!token ? (
            <Pressable
              style={[styles.vkLoginBtn, { backgroundColor: "#4C75A3" }, isSigningIn && { opacity: 0.65 }]}
              onPress={() => void signIn()}
              disabled={isSigningIn}
            >
              {isSigningIn ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <Ionicons name="logo-vk" size={24} color="#fff" />
              )}
              <Text style={styles.vkLoginText}>
                {isSigningIn ? t.settings.signingIn : t.settings.signIn}
              </Text>
            </Pressable>
          ) : (
            <View style={[styles.connectedBanner, { backgroundColor: `${palette.success}15`, borderColor: `${palette.success}40` }]}>
              <Ionicons name="checkmark-circle" size={20} color={palette.success} />
              <Text style={[styles.connectedText, { color: palette.success }]}>{t.settings.connected}</Text>
              <Pressable
                style={[styles.logoutBtn, { backgroundColor: `${palette.danger}15`, borderColor: `${palette.danger}40` }]}
                onPress={logout}
              >
                <Ionicons name="log-out-outline" size={16} color={palette.danger} />
                <Text style={[styles.logoutText, { color: palette.danger }]}>{t.settings.logout}</Text>
              </Pressable>
            </View>
          )}

          <View style={styles.rowInputs}>
            <View style={styles.half}>
              <Text style={[styles.label, { color: palette.text }]}>{t.settings.groupLabel}</Text>
              <TextInput
                value={localGroupId}
                onChangeText={(value: string) => setLocalGroupId(value.replace(/[^\d]/g, ""))}
                placeholder="203785966"
                placeholderTextColor={palette.subtle}
                style={[styles.input, { backgroundColor: palette.surface, borderColor: `${palette.border}80`, color: palette.text }]}
                keyboardType="number-pad"
              />
            </View>
            <View style={styles.half}>
              <Text style={[styles.label, { color: palette.text }]}>{t.settings.topicLabel}</Text>
              <TextInput
                value={localTopicId}
                onChangeText={(value: string) => setLocalTopicId(value.replace(/[^\d]/g, ""))}
                placeholder="47515406"
                placeholderTextColor={palette.subtle}
                style={[styles.input, { backgroundColor: palette.surface, borderColor: `${palette.border}80`, color: palette.text }]}
                keyboardType="number-pad"
              />
            </View>
          </View>

          <Pressable
            style={({ pressed }: { pressed: boolean }) => [
              styles.resetDefaultsButton,
              pressed && { opacity: 0.7 }
            ]}
            onPress={resetGroupArgsLocal}
          >
            <Text style={[styles.resetDefaultsText, { color: palette.muted }]}>{t.settings.resetGroupDefaults || "Rétablir les valeurs par défaut"}</Text>
          </Pressable>
        </Section>

        <Section title={t.profiles.title}>
          <Text style={[styles.inlineText, { color: palette.muted, fontSize: 12 }]}>{t.profiles.hint}</Text>
          {profiles.map((profile) => {
            const active = profile.id === activeProfile.id;
            return (
              <View key={profile.id} style={styles.cardItemRow}>
                <Pressable
                  style={[styles.rowText, { flexDirection: "row", alignItems: "center", gap: 10 }]}
                  accessibilityLabel={t.profiles.switchTo.replace("{name}", profile.name)}
                  onPress={() => void switchProfile(profile.id)}
                >
                  <Ionicons
                    name={active ? "radio-button-on" : "radio-button-off"}
                    size={20}
                    color={active ? accent.accentBright : palette.subtle}
                  />
                  <Text style={[styles.label, { color: palette.text }]}>{profile.name}</Text>
                  {active && (
                    <Text style={[styles.inlineText, { color: accent.accentBright, fontSize: 12, fontWeight: "800" }]}>
                      {t.profiles.active}
                    </Text>
                  )}
                </Pressable>
                {profile.id !== profiles[0].id && (
                  <Pressable hitSlop={8} onPress={() => setProfileToDelete(profile)}>
                    <Ionicons name="trash-outline" size={18} color={palette.danger} />
                  </Pressable>
                )}
              </View>
            );
          })}
          <View style={[styles.rowInputs, { alignItems: "center" }]}>
            <TextInput
              value={newProfileName}
              onChangeText={setNewProfileName}
              placeholder={t.profiles.addPlaceholder}
              placeholderTextColor={palette.subtle}
              maxLength={30}
              returnKeyType="done"
              onSubmitEditing={() => void handleAddProfile()}
              style={[styles.input, { flex: 1, backgroundColor: palette.surface, borderColor: `${palette.border}80`, color: palette.text }]}
            />
            <Pressable
              style={({ pressed }: { pressed: boolean }) => [
                styles.input,
                { backgroundColor: `${accent.accent}20`, borderColor: `${accent.accent}40`, flexDirection: "row", alignItems: "center", gap: 6 },
                (pressed || !newProfileName.trim()) && { opacity: 0.5 },
              ]}
              disabled={!newProfileName.trim()}
              onPress={() => void handleAddProfile()}
            >
              <Ionicons name="person-add-outline" size={16} color={accent.accentBright} />
              <Text style={{ color: accent.accentBright, fontWeight: "800" }}>{t.profiles.add}</Text>
            </Pressable>
          </View>
        </Section>

        <Section title={t.settings.prefsTitle}>
          <View style={styles.cardItemRow}>
            <View style={styles.rowText}>
              <Text style={[styles.label, { color: palette.text }]}>{t.settings.languageLabel}</Text>
              <Text style={[styles.inlineText, { color: palette.muted }]}>
                {language === "fr" ? "Français" : language === "ru" ? "Русский" : "English"}
              </Text>
            </View>
            <View style={styles.langSwitch}>
              <Text
                style={[
                  styles.langOption,
                  language === "fr" && { backgroundColor: accent.accent, color: "#fff" },
                  { color: language === "fr" ? "#fff" : palette.muted }
                ]}
                onPress={() => setLang("fr")}
              >
                FR
              </Text>
              <Text
                style={[
                  styles.langOption,
                  language === "en" && { backgroundColor: accent.accent, color: "#fff" },
                  { color: language === "en" ? "#fff" : palette.muted }
                ]}
                onPress={() => setLang("en")}
              >
                EN
              </Text>
              <Text
                style={[
                  styles.langOption,
                  language === "ru" && { backgroundColor: accent.accent, color: "#fff" },
                  { color: language === "ru" ? "#fff" : palette.muted }
                ]}
                onPress={() => setLang("ru")}
              >
                RU
              </Text>
            </View>
          </View>

          {/* Download Folder Picker */}
          <Pressable
            style={[styles.folderPickerRow, { borderColor: `${palette.border}50` }]}
            onPress={handlePickFolder}
          >
            <View style={[styles.folderIcon, { backgroundColor: `${accent.accent}15`, borderColor: `${accent.accent}30` }]}>
              <Ionicons name="folder-open" size={22} color={accent.accentBright} />
            </View>
            <View style={styles.folderTextContainer}>
              <Text style={[styles.label, { color: palette.text }]}>
                {t.settings.downloadFolderLabel || "Dossier de téléchargement"}
              </Text>
              <Text style={[styles.folderPath, { color: palette.muted }]} numberOfLines={1}>
                {downloadPath ? getFolderDisplayName(downloadPath) : t.settings.tapToChoose}
              </Text>
            </View>
            <Ionicons name="chevron-forward" size={20} color={palette.subtle} />
          </Pressable>

        </Section>

        <Section title={t.settings.maintenanceTitle}>
          <Pressable style={styles.cardItemRow} onPress={() => void handleExportList()} disabled={isExporting}>
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={[styles.label, { color: palette.text }]}>{t.settings.exportList}</Text>
              <Text style={{ fontSize: 11, color: palette.muted }}>
                {exportProgress?.total
                  ? t.settings.exportListLoading.replace("{done}", String(exportProgress.done)).replace("{total}", String(exportProgress.total))
                  : t.settings.exportListDescription}
              </Text>
            </View>
            {isExporting
              ? <ActivityIndicator size="small" color={accent.accentBright} />
              : <Ionicons name="download-outline" size={18} color={accent.accentBright} />}
          </Pressable>
          <Pressable style={styles.cardItemRow} onPress={() => void handleCheckLinks()}>
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={[styles.label, { color: palette.text }]}>{t.settings.checkLinks}</Text>
              <Text style={{ fontSize: 11, color: palette.muted }}>
                {linkProgress
                  ? (linkProgress.step === "series" ? t.settings.checkLinksLoading : t.settings.checkLinksProgress)
                    .replace("{done}", String(linkProgress.done)).replace("{total}", String(linkProgress.total))
                  : t.settings.checkLinksDescription}
              </Text>
            </View>
            {linkProgress
              ? <ActivityIndicator size="small" color={accent.accentBright} />
              : <Ionicons name="link-outline" size={18} color={accent.accentBright} />}
          </Pressable>
          <Pressable style={styles.cardItemRow} onPress={handleResetDatabase}>
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={[styles.label, { color: palette.text }]}>{t.settings.resetDatabase || "Réinitialiser la base de données"}</Text>
              <Text style={{ fontSize: 11, color: palette.muted }}>
                {t.settings.resetDatabaseDescription || "Supprime l'index et les fichiers téléchargés"}
              </Text>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Ionicons name="trash-outline" size={18} color={palette.danger} />
            </View>
          </Pressable>
        </Section>

        <Text style={styles.versionText}>VKomic v{Constants.expoConfig?.version ?? "?"}</Text>
      </ScrollView>

      {/* Bouton Sauvegarder global */}
      {hasChanges && (
        <View style={[styles.saveBarContainer, { backgroundColor: palette.background }]}>
          <Pressable
            style={({ pressed }: { pressed: boolean }) => [
              styles.saveBar,
              {
                backgroundColor: saved ? `${palette.success}20` : `${accent.accent}20`,
                borderColor: saved ? `${palette.success}40` : `${accent.accent}40`,
              },
              pressed && { opacity: 0.9, transform: [{ scale: 0.98 }] }
            ]}
            onPress={handleSaveAll}
          >
            <View style={[styles.saveIconBox, { backgroundColor: saved ? `${palette.success}30` : `${accent.accent}30`, borderColor: saved ? `${palette.success}50` : `${accent.accent}50` }]}>
              <Ionicons
                name={saved ? "checkmark-circle" : "save"}
                size={20}
                color={saved ? palette.success : accent.accentBright}
              />
            </View>
            <Text style={[styles.saveBarText, { color: saved ? palette.success : accent.accentBright }]}>
              {saved ? (t.settings.saved || "Enregistré !") : (t.settings.save || "Sauvegarder")}
            </Text>
          </Pressable>
        </View>
      )}

      {/* Dialog de confirmation pour le dossier de téléchargement */}
      <ConfirmDialog
        visible={folderDialog.visible}
        onClose={() => setFolderDialog({ visible: false, folderName: "", folderUri: "" })}
        onConfirm={confirmFolderChange}
        title={t.settings.changeFolderTitle}
        message={t.settings.changeFolderMsg.replace("{folder}", folderDialog.folderName)}
        confirmText={t.common.confirm}
        cancelText={t.common.cancel}
        icon="folder-open"
        variant="success"
        palette={palette}
        accent={accent.accent}
      />

      <ConfirmDialog
        visible={!!profileToDelete}
        onClose={() => setProfileToDelete(null)}
        onConfirm={async () => {
          if (profileToDelete) await removeProfile(profileToDelete.id);
          setProfileToDelete(null);
        }}
        title={t.profiles.deleteTitle}
        message={t.profiles.deleteMsg.replace("{name}", profileToDelete?.name ?? "")}
        confirmText={t.common.delete}
        cancelText={t.common.cancel}
        icon="trash"
        variant="danger"
        palette={palette}
        accent={accent.accent}
      />

      {/* Dialog de confirmation pour la réinitialisation */}
      <ConfirmDialog
        visible={resetDialog}
        onClose={() => setResetDialog(false)}
        onConfirm={confirmResetDatabase}
        title={t.settings.resetConfirmTitle}
        message={t.settings.resetConfirmMsg}
        confirmText={t.settings.resetConfirmAction}
        cancelText={t.common.cancel}
        icon="trash"
        variant="danger"
        palette={palette}
        accent={accent.accent}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  headerGradient: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    paddingBottom: spacing.md,
  },
  headerPanel: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.lg,
  },
  headerTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  headerTitle: {
    fontSize: 24,
    fontWeight: "900",
  },
  headerSubtitle: {
    fontSize: 12,
    fontWeight: "700",
    marginTop: 2,
  },
  headerIconRow: {
    alignSelf: "flex-end",
  },
  headerIcon: {
    width: 42,
    height: 42,
    borderRadius: radius.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  content: {
    padding: spacing.lg,
    paddingBottom: spacing.xl + 40,
    gap: spacing.lg,
  },
  label: {
    fontWeight: "800",
    fontSize: 14,
  },
  input: {
    borderRadius: radius.md,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    fontWeight: "700",
  },
  inlineInfo: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: spacing.xs,
  },
  inlineText: {
    fontSize: 13,
  },
  rowInputs: {
    flexDirection: "row",
    gap: spacing.sm,
    marginTop: spacing.md,
  },
  half: {
    flex: 1,
    gap: spacing.xs,
  },
  cardItem: {
    backgroundColor: "transparent",
    paddingVertical: spacing.sm,
  },
  cardItemRow: {
    paddingVertical: spacing.md,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(0,0,0,0.05)',
  },
  rowText: {
    flex: 1,
    gap: 2,
  },
  langSwitch: {
    flexDirection: "row",
    borderRadius: radius.md,
    backgroundColor: 'rgba(0,0,0,0.05)',
    overflow: "hidden",
  },
  langOption: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    fontWeight: "900",
    fontSize: 12,
  },
  langOptionBtn: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    justifyContent: "center",
    alignItems: "center",
  },
  resetDefaultsButton: {
    marginTop: spacing.sm,
    alignSelf: 'flex-end',
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
  },
  resetDefaultsText: {
    fontSize: 11,
    fontWeight: "700",
    textDecorationLine: 'underline',
  },
  authButtonWrap: {
    marginTop: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1,
    overflow: "hidden",
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 4,
    elevation: 3,
  },
  authButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: spacing.lg,
    paddingVertical: 12,
    borderRadius: radius.md,
    gap: 12,
  },
  authButtonText: {
    color: "#fff",
    fontWeight: "900",
    fontSize: 14,
    flex: 1,
    textAlign: "center",
  },
  saveBarContainer: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    padding: spacing.md,
    paddingBottom: spacing.lg,
  },
  saveBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.md,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.lg,
    borderRadius: radius.md,
    borderWidth: 1,
  },
  saveIconBox: {
    width: 42,
    height: 42,
    borderRadius: radius.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  saveBarText: {
    fontWeight: "900",
    fontSize: 16,
  },
  tokenCard: {
    flexDirection: "row",
    alignItems: "center",
    marginTop: spacing.md,
    padding: spacing.md,
    borderRadius: radius.lg,
    borderWidth: 1,
    gap: spacing.md,
  },
  tokenIconBox: {
    width: 44,
    height: 44,
    borderRadius: radius.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  tokenTextContainer: {
    flex: 1,
    gap: 4,
  },
  tokenTitle: {
    fontSize: 14,
    fontWeight: "900",
  },
  tokenDescription: {
    fontSize: 12,
    fontWeight: "600",
    lineHeight: 16,
  },
  tokenArrowBox: {
    width: 36,
    height: 36,
    borderRadius: radius.sm,
    alignItems: "center",
    justifyContent: "center",
  },
  tokenHelpContainer: {
    marginTop: spacing.md,
    gap: spacing.sm,
  },
  tokenHelpText: {
    fontSize: 12,
    fontWeight: "600",
    lineHeight: 18,
  },
  tokenHelpLink: {
    fontWeight: "800",
    textDecorationLine: "underline",
  },
  tokenBadgesRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    flexWrap: "wrap",
  },
  tokenBadge: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    borderRadius: radius.sm,
    borderWidth: 1,
  },
  tokenBadgeText: {
    fontFamily: "monospace",
    fontSize: 12,
    fontWeight: "800",
  },
  folderPickerRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.md,
    borderWidth: 1,
    marginTop: spacing.md,
    gap: spacing.md,
  },
  folderIcon: {
    width: 48,
    height: 48,
    borderRadius: radius.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  folderTextContainer: {
    flex: 1,
    gap: 4,
  },
  folderPath: {
    fontSize: 12,
    fontWeight: "600",
  },
  vkLoginBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.lg,
    borderRadius: radius.lg,
  },
  vkLoginText: {
    color: "#fff",
    fontSize: 16,
    fontWeight: "900",
  },
  connectedBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.md,
    borderRadius: radius.lg,
    borderWidth: 1,
  },
  connectedText: {
    flex: 1,
    fontSize: 14,
    fontWeight: "800",
  },
  logoutBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.sm,
    borderWidth: 1,
  },
  logoutText: {
    fontSize: 12,
    fontWeight: "800",
  },
  versionText: {
    textAlign: "center",
    fontSize: 11,
    color: "#888",
    marginTop: spacing.xl,
    marginBottom: spacing.md,
    opacity: 0.6,
  },
});
