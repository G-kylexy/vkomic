import { useMemo, memo, useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  BackHandler,
  useWindowDimensions,
  TouchableOpacity,
  Image,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import { FlashList, FlashListRef } from "@shopify/flash-list";

import { TabId } from "../components/BottomNav";
import { getT, formatFilesCount, formatResultsCount, formatMessagesCount, formatLastActivity, Language } from "../i18n";
import { useAppData, useDownloads } from "../context/AppDataContext";
import { useVk } from "../context/VkContext";
import { useVkSignIn } from "../hooks/useVkSignIn";
import { palette as defaultPalette, radius, spacing, tabAccents } from "../theme";
import { VkNode, DownloadItem } from "../types";

type AccentType = {
  accent: string;
  accentBright: string;
  accentMuted: string;
  gradient: [string, string];
  gradientBright: [string, string];
};

const getColumnCount = (screenWidth: number) => (screenWidth > 900 ? 3 : screenWidth > 600 ? 2 : 1);

// One FlashList renders the folder grid and the file box: folders are grouped
// into rows of getColumnCount() cards, and the box is drawn piece by piece.
type HomeListItem =
  | { kind: "folders"; key: string; nodes: VkNode[]; isLast: boolean }
  | { kind: "fileHeader"; key: string }
  | { kind: "file"; key: string; node: VkNode; isFirst: boolean; isLast: boolean };

const stylesWithPalette = (p: typeof defaultPalette, a: AccentType, screenWidth: number = 400) => {
  const isLargeTablet = screenWidth > 900;
  const isTablet = screenWidth > 600;
  const numColumns = getColumnCount(screenWidth);
  const gap = isLargeTablet ? spacing.md : spacing.sm;
  const availableWidth = screenWidth - (spacing.lg * 2);
  const itemWidth = (availableWidth - (gap * (numColumns - 1))) / numColumns;

  return StyleSheet.create({
    root: { flex: 1 },
    headerGradient: { paddingHorizontal: spacing.lg, paddingTop: spacing.lg, paddingBottom: spacing.md },
    headerTop: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
    headerTitle: { fontSize: 24, fontWeight: "900", color: p.text },
    headerSubtitle: { fontSize: 12, fontWeight: "700", color: p.muted, marginTop: 2 },

    headerActions: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
    pingBadge: { flexDirection: "row", alignItems: "center", gap: 6, backgroundColor: p.surface, paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.md, borderWidth: 1, borderColor: `${p.border}50` },
    syncBtnSmall: { width: 38, height: 38, borderRadius: radius.md, backgroundColor: a.accent, alignItems: "center", justifyContent: "center" },
    syncBtnDisabled: { opacity: 0.5 },
    searchBarContainer: { paddingHorizontal: spacing.lg, paddingBottom: spacing.md, marginTop: spacing.xs },
    searchInner: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      backgroundColor: p.surface,
      borderRadius: radius.md,
      paddingHorizontal: 15,
      paddingVertical: 12,
      borderWidth: 1,
      borderColor: `${p.border}50`,
    },
    searchInput: { flex: 1, color: p.text, fontSize: 15, fontWeight: "700" },
    clearBtn: { padding: 6 },
    breadcrumbs: { paddingHorizontal: spacing.lg, paddingTop: spacing.sm, paddingBottom: spacing.sm, flexDirection: "row", alignItems: "center", overflow: "hidden" },
    breadcrumbScroll: { flex: 1, flexShrink: 1 },
    breadcrumbInner: { flexDirection: "row", alignItems: "center", paddingRight: spacing.sm },
    crumb: { flexDirection: "row", alignItems: "center", gap: 6, marginRight: 8, flexShrink: 0, backgroundColor: `${p.surface}`, paddingHorizontal: 12, paddingVertical: 10, borderRadius: radius.md, borderWidth: 1, borderColor: `${p.border}50`, minHeight: 40 },
    crumbText: { color: p.muted, fontSize: 14, fontWeight: "700" },
    sortPill: { flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0, backgroundColor: p.surface, paddingHorizontal: 12, paddingVertical: 10, borderRadius: radius.md, borderWidth: 1, borderColor: `${p.border}50`, minHeight: 40 },
    sortPillActive: { backgroundColor: `${a.accent}25`, borderColor: `${a.accent}80` },
    container: { flex: 1 },
    content: { paddingHorizontal: spacing.lg },
    listHeader: { gap: spacing.xs, paddingBottom: spacing.xs },
    statsRow: { flexDirection: "row", backgroundColor: p.surface, borderRadius: radius.lg, padding: spacing.lg, marginBottom: spacing.md, borderWidth: 1, borderColor: `${a.accent}30`, alignItems: "center" },
    statItem: { flex: 1, alignItems: "center" },
    statValue: { color: a.accentBright, fontSize: 18, fontWeight: "900" },
    statLabel: { color: p.subtle, fontSize: 10, fontWeight: "700", textTransform: "uppercase", marginTop: 2, textAlign: "center" },
    statDivider: { width: 1, height: 30, backgroundColor: `${p.border}50` },
    emptyCard: { backgroundColor: p.card, borderRadius: radius.lg, borderWidth: 1, borderColor: `${p.border}80`, padding: spacing.lg, gap: 10 },
    emptyTitle: { color: p.text, fontSize: 16, fontWeight: "900" },
    emptySubtitle: { color: p.muted, fontSize: 13, lineHeight: 18 },
    primaryCta: { marginTop: 4, alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: a.accent, borderRadius: radius.md, paddingHorizontal: 12, paddingVertical: 10 },
    primaryCtaText: { color: "#fff", fontWeight: "900" }, // OK: #fff sur fond accent coloré
    errorPill: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 10, borderRadius: radius.lg, borderWidth: 1, borderColor: `${p.danger}55`, backgroundColor: `${p.danger}12` },
    errorText: { color: p.muted, fontWeight: "700", flex: 1 },
    infoPill: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 10, borderRadius: radius.lg, borderWidth: 1, borderColor: `${a.accent}55`, backgroundColor: `${a.accent}12` },
    infoText: { color: p.muted, fontWeight: "700", flex: 1, fontSize: 12 },
    folderGridRow: { flexDirection: "row", gap: gap, marginBottom: gap },
    folderGridRowLast: { marginBottom: spacing.lg },
    folderRow: {
      flexDirection: "row", // jaquette à gauche, titre à droite, aussi sur tablette
      alignItems: "center",
      backgroundColor: p.card,
      borderRadius: radius.xl,
      paddingHorizontal: isTablet ? spacing.lg : spacing.xl,
      // Peu de marge en haut et en bas : la jaquette occupe la hauteur de la carte
      // et 3 rangées tiennent en entier sur tablette.
      paddingVertical: spacing.xs,
      gap: isTablet ? spacing.md : spacing.lg,
      minHeight: isTablet ? 120 : 96,
      width: itemWidth,
      borderWidth: 1,
      borderColor: `${p.border}50`
    },
    folderRowIcon: { width: 44, height: 44, borderRadius: radius.md, backgroundColor: `${a.accent}15`, borderWidth: 1, borderColor: `${a.accent}30`, alignItems: "center", justifyContent: "center" },
    folderRowChevron: { display: isTablet ? "none" : "flex" },
    folderRowText: { flex: 1, gap: 6 },
    folderRowStars: { flexDirection: "row", alignItems: "center", gap: 2, marginTop: 5 },
    folderRowDate: { flexDirection: "row", alignItems: "center", gap: 5 },
    folderRowDateText: { flexShrink: 1, color: p.subtle, fontSize: 12, fontWeight: "700" },
    folderRowStats: { flexShrink: 1, color: p.muted, fontSize: 12, fontWeight: "700", marginLeft: 6 },
    folderRowTitle: { color: p.text, fontSize: isTablet ? 14 : 16, fontWeight: "900" },
    searchCountRow: { flexDirection: "row", alignItems: "center", gap: 4, marginBottom: spacing.xs },
    searchCountText: { color: a.accentBright, fontSize: 11, fontWeight: "800", textTransform: "uppercase" },
    fileBoxTop: {
      backgroundColor: p.surface,
      borderTopLeftRadius: radius.lg,
      borderTopRightRadius: radius.lg,
      borderWidth: 1,
      borderBottomWidth: 0,
      borderColor: `${p.border}50`,
      overflow: "hidden",
    },
    fileBoxHeader: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderBottomWidth: 1,
      borderBottomColor: `${p.border}80`,
      backgroundColor: p.surface,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between"
    },
    bulkBtn: { flexDirection: "row", alignItems: "center", gap: 6, backgroundColor: `${a.accent}15`, paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.sm },
    bulkBtnText: { color: a.accentBright, fontSize: 11, fontWeight: "900" },
    fileBoxTitle: { color: p.text, fontWeight: "900", fontSize: 12 },
    fileItem: {
      backgroundColor: p.surface,
      borderLeftWidth: 1,
      borderRightWidth: 1,
      borderColor: `${p.border}50`,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.md,
    },
    fileItemFirst: { paddingTop: spacing.lg },
    fileItemLast: {
      borderBottomWidth: 1,
      borderBottomLeftRadius: radius.lg,
      borderBottomRightRadius: radius.lg,
      paddingBottom: spacing.lg,
    },
    fileRowContainer: { gap: 8, paddingVertical: 4 },
    fileRow: { flexDirection: "row", gap: spacing.md, alignItems: "center" },
    fileText: { flex: 1, gap: 4 },
    fileTitle: { color: p.text, fontWeight: "800", fontSize: 13 },
    fileSub: { color: p.muted, fontWeight: "700", fontSize: 11 },
    fileActionsRow: { flexDirection: "row", alignItems: "center", gap: 8 },
    downloadControls: { flexDirection: "row", alignItems: "center" },
    miniActionBtn: { padding: 2 },
    fileAction: { backgroundColor: a.accent, borderRadius: radius.md, paddingHorizontal: 10, paddingVertical: 8 },
    fileActionDone: { backgroundColor: p.card, borderWidth: 1, borderColor: `${p.border}80` },
    fileActionText: { color: "#fff", fontWeight: "900", fontSize: 11 },
    splitAction: { flexDirection: "row", borderRadius: radius.md, overflow: "hidden", borderWidth: 1, borderColor: `${p.border}80`, backgroundColor: p.surface },
    splitBtn: { flexDirection: "row", alignItems: "center", justifyContent: "center", paddingVertical: 8, paddingHorizontal: 10, gap: 4 },
    splitBtnPrimary: { backgroundColor: `${a.accent}12` },
    splitBtnDanger: { backgroundColor: `${p.danger}08` },
    splitDivider: { width: 1, backgroundColor: `${p.border}80` },
    splitBtnText: { fontWeight: "900", fontSize: 10, textTransform: "uppercase" },
    progressContainer: { height: 14, backgroundColor: p.surface, borderRadius: 7, overflow: "hidden", marginTop: 2, flexDirection: "row", alignItems: "center", borderWidth: 1, borderColor: `${p.border}50` },
    progressBar: { height: "100%" },
    progressText: { position: "absolute", width: "100%", textAlign: "center", fontSize: 9, fontWeight: "900", color: p.text },
    // Jaquette au format BD (ratio ~1,4), plus grande sur tablette.
    coverThumb: { width: isTablet ? 84 : 64, height: isTablet ? 118 : 90, borderRadius: radius.sm, borderWidth: 1, borderColor: `${p.border}50`, backgroundColor: p.surface },
    iconTile: { width: 38, height: 38, borderRadius: radius.sm, backgroundColor: p.surface, borderWidth: 1, borderColor: `${p.border}80`, alignItems: "center", justifyContent: "center" },
    loadingOverlay: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: "rgba(0,0,0,0.45)", alignItems: "center", justifyContent: "center", padding: spacing.lg },
    loadingCard: { backgroundColor: p.surface, borderRadius: radius.lg, borderWidth: 1, borderColor: `${p.border}80`, padding: spacing.lg, alignItems: "center", gap: 10, minWidth: 200 },
    loadingText: { color: p.muted, fontWeight: "800" },
    loadingIndicator: { color: a.accentBright },
  });
};

type FolderRowProps = {
  node: VkNode;
  palette: typeof defaultPalette;
  accent: AccentType;
  styles: ReturnType<typeof stylesWithPalette>;
  onPress: (node: VkNode) => void | Promise<void>;
  /** 1 à 5 étoiles selon les J'aime, par rapport aux autres séries du dossier. */
  stars?: number;
  showDate: boolean;
  language: Language;
};

const STAR_COLOR = "#F5B301";
/** Dernier message il y a moins de 7 jours : mis en avant. */
const isRecent = (unixSeconds: number) => Date.now() - unixSeconds * 1000 < 7 * 86400000;

type SortMode = "name" | "likes" | "date";
const NEXT_SORT: Record<SortMode, SortMode> = { name: "likes", likes: "date", date: "name" };

const FolderRow = memo<FolderRowProps>(({ node, palette: p, accent, styles, onPress, stars, showDate, language }) => {
  const handlePress = useCallback(() => void onPress(node), [node, onPress]);
  const iconName = node.type === "category" ? "albums" : "folder-open";

  return (
    <Pressable
      style={({ pressed }) => [
        styles.folderRow,
        pressed && { opacity: 0.7, transform: [{ scale: 0.98 }] },
      ]}
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityLabel={`Ouvrir le dossier ${node.title}`}
      accessibilityHint="Appuyez pour voir le contenu"
    >
      {node.coverUrl ? (
        <Image source={{ uri: node.coverUrl }} style={styles.coverThumb} resizeMode="cover" />
      ) : (
        <View style={styles.folderRowIcon}>
          <Ionicons name={iconName as any} size={20} color={accent.accentBright} />
        </View>
      )}
      <View style={styles.folderRowText}>
        <Text style={styles.folderRowTitle} numberOfLines={2}>{node.title}</Text>
        {stars !== undefined && node.likes !== undefined && (
          <View style={styles.folderRowStars} accessibilityLabel={`${stars} / 5`}>
            {[1, 2, 3, 4, 5].map((i) => (
              <Ionicons key={i} name={i <= stars ? "star" : "star-outline"} size={13} color={STAR_COLOR} />
            ))}
            <Text style={styles.folderRowStats} numberOfLines={1}>
              {node.likes} ♥{showDate && node.updated ? "" : ` · ${formatMessagesCount(node.messages ?? 0, language)}`}
            </Text>
          </View>
        )}
        {showDate && node.updated ? (
          <View style={styles.folderRowDate}>
            <Ionicons name="time-outline" size={13} color={isRecent(node.updated) ? accent.accentBright : p.subtle} />
            <Text style={[styles.folderRowDateText, isRecent(node.updated) && { color: accent.accentBright }]} numberOfLines={1}>
              {formatLastActivity(node.updated, language)}
              {node.messages !== undefined ? ` · ${formatMessagesCount(node.messages, language)}` : ""}
            </Text>
          </View>
        ) : null}
      </View>
      {/* Sur tablette, les cartes en grille sont trop étroites pour le chevron */}
      <Ionicons name="chevron-forward" size={16} color={p.subtle} style={styles.folderRowChevron} />
    </Pressable>
  );
});

type FileRowProps = {
  node: VkNode;
  palette: typeof defaultPalette;
  accent: AccentType;
  styles: ReturnType<typeof stylesWithPalette>;
  download: DownloadItem | null;
  t: any;
  onDownload: (node: VkNode) => void;
  onPause: (id: string) => void;
  onResume: (id: string) => void;
  onCancel: (id: string) => void;
  onOpen: (file: { uri: string; title: string }) => void;
  onNavigateLibrary: () => void;
};

const FileRow = memo<FileRowProps>(({
  node, palette: p, accent, styles, download: d, t, onDownload, onPause, onResume, onCancel, onOpen, onNavigateLibrary
}) => {
  const ext = (node.extension || "").toUpperCase();
  const fileTheme = useMemo(() => {
    const e = ext.toUpperCase();
    if (e === "PDF") return { icon: "document-text", color: "#f472b6", bg: "#f472b610" }; // Rose franc (Pink 400)
    if (e === "CBZ" || e === "CBR") return { icon: "book", color: "#8b5cf6", bg: "#8b5cf610" }; // Violet
    if (e === "ZIP" || e === "RAR" || e === "7Z") return { icon: "archive", color: "#f59e0b", bg: "#f59e0b10" }; // Amber
    if (["JPG", "JPEG", "PNG", "WEBP"].includes(e)) return { icon: "image", color: "#10b981", bg: "#10b98110" }; // Emerald
    return { icon: "document", color: p.muted, bg: p.surface };
  }, [ext, p]);

  return (
    <View style={styles.fileRowContainer}>
      <View style={styles.fileRow}>
        {node.coverUrl ? (
          <Image source={{ uri: node.coverUrl }} style={styles.coverThumb} resizeMode="cover" />
        ) : (
          <View style={[styles.iconTile, { backgroundColor: fileTheme.bg, borderColor: `${fileTheme.color}30` }]}>
            <Ionicons name={fileTheme.icon as any} size={20} color={fileTheme.color} />
          </View>
        )}
        <View style={styles.fileText}>
          <Text style={styles.fileTitle} numberOfLines={2}>{node.title}</Text>
          <Text style={styles.fileSub} numberOfLines={1}>
            {node.extension || "FILE"}
          </Text>
          {d?.status === "error" && d.errorReason && (
            <Text style={[styles.fileSub, { color: p.danger }]} numberOfLines={1}>
              {{
                vkUnavailable: t.downloads.labelVkUnavailable,
                vkDeleted: t.downloads.labelVkDeleted,
                vkRefused: t.downloads.labelVkRefused,
                vkRateLimited: t.downloads.labelVkRateLimited,
                networkError: t.downloads.labelNetwork,
                fsError: t.downloads.labelFileSystem,
              }[d.errorReason]}
            </Text>
          )}
        </View>

        <View style={styles.fileActionsRow}>
          {d?.status === "downloading" || d?.status === "pending" || d?.status === "paused" ? (
            <View style={styles.splitAction} accessibilityRole="toolbar">
              <Pressable
                style={({ pressed }) => [styles.splitBtn, styles.splitBtnPrimary, pressed && { opacity: 0.7 }]}
                onPress={() => d.status === "paused" ? onResume(d.id) : onPause(d.id)}
                accessibilityRole="button"
                accessibilityLabel={d.status === "paused" ? t.downloads.a11yResume : t.downloads.a11yPause}
              >
                <Ionicons
                  name={d.status === "paused" ? "play" : "pause"}
                  size={14}
                  color={accent.accentBright}
                />
                <Text style={[styles.splitBtnText, { color: accent.accentBright }]}>
                  {d.status === "paused" ? t.downloads.actionResume : t.downloads.actionPause}
                </Text>
              </Pressable>
              <View style={styles.splitDivider} />
              <Pressable
                style={({ pressed }) => [styles.splitBtn, styles.splitBtnDanger, pressed && { opacity: 0.7 }]}
                onPress={() => onCancel(d.id)}
                accessibilityRole="button"
                accessibilityLabel={t.downloads.a11yCancel}
              >
                <Ionicons name="stop" size={14} color={p.danger} />
              </Pressable>
            </View>
          ) : (
            <Pressable
              style={[
                styles.fileAction,
                d?.status === "completed" && styles.fileActionDone,
                (d?.status === "error" || d?.status === "canceled") && { backgroundColor: p.muted }
              ]}
              onPress={() => {
                if (d?.status === "completed") {
                  if (["pdf", "cbz", "cbr"].includes(node.extension?.toLowerCase() ?? "") && d.path) {
                    // Le lecteur accepte tel quel un chemin, un file:// ou un content:// (dossier SAF).
                    onOpen({ uri: d.path, title: node.title });
                  } else {
                    onNavigateLibrary();
                  }
                } else {
                  void onDownload(node);
                }
              }}
              accessibilityRole="button"
              accessibilityLabel={d?.status === "completed" ? `Ouvrir ${node.title}` : `Télécharger ${node.title}`}
            >
              <Text style={[styles.fileActionText, { color: p.background === "#F5F1E8" && d?.status !== "completed" ? p.text : "#fff" }]}>
                {d?.status === "completed" ? t.browser.open : t.browser.download}
              </Text>
            </Pressable>
          )}
        </View>
      </View>

      {(d?.status === "downloading" || d?.status === "paused") && (
        <View style={styles.progressContainer}>
          <View style={[styles.progressBar, { width: `${d.progress}%`, backgroundColor: accent.accentBright }]} />
          <Text style={styles.progressText}>{d.progress}%</Text>
        </View>
      )}
    </View>
  );
});

export const HomeScreen: React.FC<{ isActive?: boolean, onNavigate?: (tab: TabId) => void }> = ({
  isActive = false,
  onNavigate,
}) => {
  const { token, language, activePalette: p } = useVk();
  const { signIn, isSigningIn } = useVkSignIn();
  const { width: screenWidth } = useWindowDimensions();
  const t = getT(language);
  const accent = tabAccents.home;
  const styles = useMemo(() => stylesWithPalette(p, accent, screenWidth), [p, accent, screenWidth]);
  const {
    syncedData,
    navPath,
    currentNodes,
    isSyncing,
    isLoadingNode,
    error,
    searchQuery,
    setSearchQuery,
    hasFullSynced,
    openNode,
    goHome,
    goUp,
    refreshCurrent,
    syncAll,
    globalSearchNodes,
    setReadingFile,
  } = useAppData();
  const {
    downloads,
    addDownload,
    pauseDownload,
    resumeDownload,
    cancelDownload,
    downloadAll,
    cancelAll,
  } = useDownloads();

  // Ref to track navPath for BackHandler
  const navPathRef = useRef(navPath);
  navPathRef.current = navPath;

  // Ref pour auto-scroll du fil d'Ariane
  const breadcrumbScrollRef = useRef<ScrollView>(null);

  // Handle hardware back button
  useEffect(() => {
    if (!isActive) return;

    const backAction = () => {
      if (navPathRef.current.length > 0) {
        goUp();
        return true; // Prevent app exit
      }
      return false; // Default behavior
    };

    const backHandler = BackHandler.addEventListener(
      "hardwareBackPress",
      backAction
    );

    return () => backHandler.remove();
  }, [isActive, goUp]);



  const isSearching = searchQuery.trim().length > 0;
  const displayNodes = isSearching ? globalSearchNodes : currentNodes;
  const showIndexHint = isSearching && !hasFullSynced;
  const showSearchEmpty = isSearching && displayNodes.length === 0;

  const stats = useMemo(() => {
    let seriesCount = 0;

    const countSeries = (nodes: VkNode[]) => {
      if (!nodes) return;
      nodes.forEach((n) => {
        // Logique permissive : On compte tout ce qui n'est pas une catégorie ni un fichier
        if (n.type !== "category" && n.type !== "file") {
          seriesCount++;
        }

        if (n.children && n.children.length > 0) {
          countSeries(n.children);
        }
      });
    };

    if (syncedData) countSeries(syncedData);
    return { indexed: seriesCount };
  }, [syncedData]);

  const downloadCounts = useMemo(() => {
    const downloaded = downloads.filter(d => d.status === "completed").length;
    const inProgress = downloads.filter(d =>
      ["downloading", "pending", "paused"].includes(d.status)
    ).length;
    return { downloaded, inProgress };
  }, [downloads]);

  const uniqueDisplayNodes = useMemo(() => {
    const seen = new Set<string>();
    return displayNodes.filter((node) => {
      if (seen.has(node.id)) return false;
      seen.add(node.id);
      return true;
    });
  }, [displayNodes]);

  const [sortMode, setSortMode] = useState<SortMode>("name");
  const rawFolderNodes = useMemo(
    () => uniqueDisplayNodes.filter((n: VkNode) => n.type !== "file"),
    [uniqueDisplayNodes],
  );
  // Racine : catégories ; 1er niveau : genres. Ni étoiles, ni date, ni tri avant le 2e niveau.
  const showSeriesStats = !isSearching && navPath.length >= 2;
  const hasLikes = showSeriesStats && rawFolderNodes.some((n) => n.likes !== undefined);
  const folderNodes = useMemo(() => {
    // Séries sans valeur connue à la fin, dans leur ordre d'origine (tri stable).
    if (!showSeriesStats) return rawFolderNodes;
    if (sortMode === "likes") return [...rawFolderNodes].sort((a, b) => (b.likes ?? -1) - (a.likes ?? -1));
    if (sortMode === "date") return [...rawFolderNodes].sort((a, b) => (b.updated ?? -1) - (a.updated ?? -1));
    return rawFolderNodes;
  }, [rawFolderNodes, sortMode, showSeriesStats]);

  // Étoiles relatives au dossier : 5 pour le cinquième des séries les plus aimées,
  // 1 pour le cinquième le moins aimé.
  const starsById = useMemo(() => {
    const likes = rawFolderNodes.map((n) => n.likes).filter((l): l is number => l !== undefined).sort((a, b) => a - b);
    const map = new Map<string, number>();
    if (!showSeriesStats || likes.length === 0) return map;
    rawFolderNodes.forEach((n) => {
      if (n.likes === undefined) return;
      let below = 0;
      while (below < likes.length && likes[below] < n.likes) below++;
      map.set(n.id, n.likes === 0 ? 1 : Math.min(5, 1 + Math.floor((below / likes.length) * 5)));
    });
    return map;
  }, [rawFolderNodes, showSeriesStats]);
  const fileNodes = useMemo(
    () => uniqueDisplayNodes.filter((n: VkNode) => n.type === "file"),
    [uniqueDisplayNodes],
  );

  // The newest download for a URL wins, as `downloads` lists newest first.
  const downloadByUrl = useMemo(() => {
    const map = new Map<string, DownloadItem>();
    for (const d of downloads) {
      if (d.url && !map.has(d.url)) map.set(d.url, d);
    }
    return map;
  }, [downloads]);

  const findDownloadState = useCallback(
    (node: VkNode) => (node.url ? downloadByUrl.get(node.url) ?? null : null),
    [downloadByUrl],
  );

  const isAnyFileActive = useMemo(
    () => fileNodes.some((node) => {
      const d = findDownloadState(node);
      return !!d && ["downloading", "pending", "paused"].includes(d.status);
    }),
    [fileNodes, findDownloadState],
  );

  const numColumns = getColumnCount(screenWidth);
  const listItems = useMemo<HomeListItem[]>(() => {
    if (!syncedData) return [];
    const items: HomeListItem[] = [];
    for (let i = 0; i < folderNodes.length; i += numColumns) {
      const nodes = folderNodes.slice(i, i + numColumns);
      items.push({ kind: "folders", key: `folders-${nodes[0].id}`, nodes, isLast: i + numColumns >= folderNodes.length });
    }
    if (fileNodes.length > 0) {
      items.push({ kind: "fileHeader", key: "file-header" });
      fileNodes.forEach((node, index) => {
        items.push({ kind: "file", key: node.id, node, isFirst: index === 0, isLast: index === fileNodes.length - 1 });
      });
    }
    return items;
  }, [syncedData, folderNodes, fileNodes, numColumns]);

  // FlashList keeps its scroll offset when the data changes: start each folder at the top.
  const listRef = useRef<FlashListRef<HomeListItem>>(null);
  const currentFolderId = navPath[navPath.length - 1]?.id;
  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [currentFolderId]);

  const openLibrary = useCallback(() => onNavigate?.("library"), [onNavigate]);

  const renderListItem = useCallback(({ item }: { item: HomeListItem }) => {
    if (item.kind === "folders") {
      return (
        <View style={[styles.folderGridRow, item.isLast && styles.folderGridRowLast]}>
          {item.nodes.map((node) => (
            <FolderRow key={node.id} node={node} palette={p} accent={accent} styles={styles} onPress={openNode} stars={starsById.get(node.id)} showDate={showSeriesStats} language={language} />
          ))}
        </View>
      );
    }
    if (item.kind === "fileHeader") {
      return (
        <View style={styles.fileBoxTop}>
          <View style={styles.fileBoxHeader}>
            <Text style={styles.fileBoxTitle}>{formatFilesCount(fileNodes.length, language)}</Text>
            <Pressable
              onPress={() => void (isAnyFileActive ? cancelAll() : downloadAll(fileNodes))}
              style={({ pressed }) => [styles.bulkBtn, isAnyFileActive && { backgroundColor: `${p.danger}15` }, pressed && { opacity: 0.7 }]}
            >
              <Ionicons
                name={isAnyFileActive ? "close-circle-outline" : "cloud-download-outline"}
                size={14}
                color={isAnyFileActive ? p.danger : p.primaryBright}
              />
              <Text style={[styles.bulkBtnText, isAnyFileActive && { color: p.danger }]}>
                {isAnyFileActive ? t.downloads.cancelAll : t.downloads.downloadAll}
              </Text>
            </Pressable>
          </View>
        </View>
      );
    }
    return (
      <View style={[styles.fileItem, item.isFirst && styles.fileItemFirst, item.isLast && styles.fileItemLast]}>
        <FileRow
          node={item.node}
          palette={p}
          accent={accent}
          styles={styles}
          download={findDownloadState(item.node)}
          t={t}
          onDownload={addDownload}
          onPause={pauseDownload}
          onResume={resumeDownload}
          onCancel={cancelDownload}
          onOpen={setReadingFile}
          onNavigateLibrary={openLibrary}
        />
      </View>
    );
  }, [
    styles, p, accent, t, language, openNode, starsById, fileNodes, isAnyFileActive, findDownloadState, openLibrary,
    addDownload, pauseDownload, resumeDownload, cancelDownload, cancelAll, downloadAll, setReadingFile,
  ]);

  return (
    <View style={[styles.root, { backgroundColor: p.background }]}>
      <LinearGradient
        colors={accent.gradientBright}
        start={{ x: 0, y: 0 }}
        end={{ x: 1, y: 1 }}
        style={styles.headerGradient}
      >
        <View style={styles.headerTop}>
          <View>
            <Text style={styles.headerTitle}>{t.nav.home || "Accueil"}</Text>
          </View>
          <View style={styles.headerActions}>
            {token && !isSyncing && (
              <Pressable
                style={styles.syncBtnSmall}
                onPress={() => void syncAll()}
                accessibilityRole="button"
                accessibilityLabel="Synchroniser"
              >
                <Ionicons name="sync" size={18} color="#fff" />
              </Pressable>
            )}
          </View>
        </View>
      </LinearGradient>

      <View style={styles.breadcrumbs}>
        <ScrollView
          ref={breadcrumbScrollRef}
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.breadcrumbScroll}
          contentContainerStyle={styles.breadcrumbInner}
          onContentSizeChange={() => {
            breadcrumbScrollRef.current?.scrollToEnd({ animated: true });
          }}
        >
          <TouchableOpacity
            style={styles.crumb}
            onPress={goHome}
            hitSlop={8}
            activeOpacity={0.6}
            delayPressIn={0}
          >
            <Ionicons name="apps-outline" size={16} color={p.muted} />
          </TouchableOpacity>
          {navPath.map((node: VkNode, idx: number) => {
            const isLast = idx === navPath.length - 1;
            return (
              <TouchableOpacity
                key={`${node.id}-${idx}`}
                style={styles.crumb}
                onPress={() => goUp(idx)}
                hitSlop={8}
                activeOpacity={0.6}
                delayPressIn={0}
              >
                {!isLast && <Ionicons name="chevron-forward" size={14} color={p.subtle} />}
                <Text style={styles.crumbText} numberOfLines={1} ellipsizeMode="tail">
                  {node.title}
                </Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
        {hasLikes && (
          <TouchableOpacity
            style={[styles.sortPill, sortMode !== "name" && styles.sortPillActive]}
            onPress={() => setSortMode((m) => NEXT_SORT[m])}
            hitSlop={8}
            activeOpacity={0.6}
            accessibilityRole="button"
            accessibilityState={{ selected: sortMode !== "name" }}
          >
            <Ionicons
              name={sortMode === "likes" ? "heart" : sortMode === "date" ? "time" : "text-outline"}
              size={16}
              color={sortMode !== "name" ? accent.accentBright : p.muted}
            />
            <Text style={[styles.crumbText, sortMode !== "name" && { color: accent.accentBright }]}>
              {sortMode === "likes" ? t.browser.sortByLikes : sortMode === "date" ? t.browser.sortByDate : t.browser.sortByName}
            </Text>
          </TouchableOpacity>
        )}
      </View>

      <View style={styles.searchBarContainer}>
        <View style={styles.searchInner}>
          <Ionicons name="search" size={18} color={p.muted} />
          <TextInput
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder={t.browser.searchPlaceholder || "Rechercher..."}
            placeholderTextColor={p.subtle}
            style={styles.searchInput}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel="Rechercher dans la bibliothèque"
            accessibilityHint="Entrez un terme pour rechercher des fichiers"
          />
          {Boolean(searchQuery) && (
            <Pressable onPress={() => setSearchQuery("")} style={styles.clearBtn}>
              <Ionicons name="close-circle" size={18} color={p.muted} />
            </Pressable>
          )}
        </View>
      </View>

      <FlashList
        // FlashList follows the visible items when their order changes, which hid the
        // first series above the screen after a sort: each sort gets a new list.
        key={sortMode}
        ref={listRef}
        keyboardShouldPersistTaps="handled"
        style={styles.container}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        data={listItems}
        keyExtractor={(item) => item.key}
        getItemType={(item) => item.kind}
        renderItem={renderListItem}
        ListFooterComponent={<View style={{ height: 90 }} />}
        ListHeaderComponent={
          <View style={styles.listHeader}>
            {token && !navPath.length && !searchQuery && (
              <LinearGradient
                colors={[`${accent.accent}30`, `${p.surface}80`]}
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 1 }}
                style={styles.statsRow}
              >
                <View style={styles.statItem}>
                  <Text style={styles.statValue}>{stats.indexed}</Text>
                  <Text style={styles.statLabel}>{t.home.statsIndexed}</Text>
                </View>
                <View style={styles.statDivider} />
                <View style={styles.statItem}>
                  <Text style={styles.statValue}>{downloadCounts.downloaded}</Text>
                  <Text style={styles.statLabel}>{t.home.statsDownloaded}</Text>
                </View>
                <View style={styles.statDivider} />
                <View style={styles.statItem}>
                  <Text style={styles.statValue}>{downloadCounts.inProgress}</Text>
                  <Text style={styles.statLabel}>{t.home.statsInProgress || "En cours"}</Text>
                </View>
              </LinearGradient>
            )}

            {!token && (
              <View style={styles.emptyCard}>
                <Text style={styles.emptyTitle}>{t.browser.noTokenTitle}</Text>
                <Text style={styles.emptySubtitle}>{t.browser.noTokenSubtitle}</Text>
                <Pressable
                  style={[styles.primaryCta, isSigningIn && { opacity: 0.65 }]}
                  onPress={() => void signIn()}
                  disabled={isSigningIn}
                >
                  {isSigningIn ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <Ionicons name="logo-vk" size={16} color={p.background === "#F5F1E8" ? p.text : "#fff"} />
                  )}
                  <Text style={styles.primaryCtaText}>
                    {isSigningIn ? t.settings.signingIn : t.settings.signIn}
                  </Text>
                </Pressable>
              </View>
            )}

            {token && !syncedData && !isSyncing && (
              <View style={styles.emptyCard}>
                <Text style={styles.emptyTitle}>{t.browser.emptyTitle}</Text>
                <Text style={styles.emptySubtitle}>{t.browser.emptySubtitle}</Text>
                <Pressable
                  style={styles.primaryCta}
                  onPress={() => void syncAll()}
                >
                  <Ionicons name="sync" size={16} color="#fff" />
                  <Text style={styles.primaryCtaText}>{t.browser.sync || "Synchroniser"}</Text>
                </Pressable>
              </View>
            )}

            {error && (
              <View style={styles.errorPill}>
                <Ionicons name="alert-circle-outline" size={16} color={p.danger} />
                <Text style={styles.errorText}>{error}</Text>
              </View>
            )}

            {syncedData && (
              <>
                {searchQuery && (
                  <View style={styles.searchCountRow}>
                    <Ionicons name="search" size={12} color={p.primaryBright} />
                    <Text style={styles.searchCountText}>
                      {formatResultsCount(displayNodes.length, language)}
                    </Text>
                  </View>
                )}

                {showIndexHint && (
                  <View style={styles.infoPill}>
                    <Ionicons name="information-circle-outline" size={14} color={p.primaryBright} />
                    <Text style={styles.infoText}>{t.browser.searchIndexHint}</Text>
                  </View>
                )}

                {showSearchEmpty && (
                  <View style={styles.emptyCard}>
                    <Text style={styles.emptyTitle}>{t.browser.searchEmptyTitle}</Text>
                    <Text style={styles.emptySubtitle}>{t.browser.searchEmptySubtitle}</Text>
                  </View>
                )}
              </>
            )}
          </View>
        }
      />

      {(isSyncing || isLoadingNode) && (
        <View style={styles.loadingOverlay}>
          <View style={styles.loadingCard}>
            <ActivityIndicator size="large" color={accent.accentBright} />
            <Text style={styles.loadingText}>{t.browser.loading}</Text>
          </View>
        </View>
      )}
    </View >
  );
};



