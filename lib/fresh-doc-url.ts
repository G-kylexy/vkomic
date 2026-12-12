import type { DownloadItem, VkNode } from "../types";

// VK document links (`doc.url`, signed with `hash` and `dl`) stop working after a
// while: VK then answers with a web page or 403/404 instead of the file. The
// catalog and download list keep the link from when the topic was read, so the
// topic is read again right before downloading to get the document's current link.

type FetchTopic = (token: string, groupId: string, topicId: string) => Promise<VkNode>;

// "Download all" asks for files of a topic sequentially: one VK call serves the
// next few files without hammering the API, then refreshes again once stale.
const TOPIC_CACHE_MS = 5 * 60_000;
// Large VK topics can span dozens of comment pages (rate-limited at 500 ms/page).
const TOPIC_TIMEOUT_MS = 60_000;

const SIGNED_DOC_QUERY = /[?&](?:hash|dl)=/i;

export interface RefreshDocUrlOptions {
    forceRefresh?: boolean;
}

const withTimeout = <T,>(promise: Promise<T>, ms: number) =>
    new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("VK topic read timed out")), ms);
        promise.then(
            (value) => { clearTimeout(timer); resolve(value); },
            (error) => { clearTimeout(timer); reject(error); },
        );
    });

const extractDocId = (download: Pick<DownloadItem, "id" | "vkDocId">): string | null => {
    if (download.vkDocId) {
        const stripped = download.vkDocId.replace(/^-?\d+_/, "");
        if (stripped) return stripped;
    }
    const match = download.id.match(/^doc_(?:-?\d+_)?(\d+)$/);
    return match?.[1] ?? null;
};

const childMatchesDownload = (child: VkNode, download: Pick<DownloadItem, "id" | "vkOwnerId" | "vkDocId">): boolean => {
    const ownerMatches =
        !download.vkOwnerId || !child.vkOwnerId || child.vkOwnerId === download.vkOwnerId;
    if (!ownerMatches) return false;
    if (child.id === download.id) return true;

    const targetDocId = extractDocId(download);
    if (!targetDocId) return false;
    const childDocId = child.vkDocId || child.id.match(/^doc_(?:-?\d+_)?(\d+)$/)?.[1];
    return child.type === "file" && childDocId === targetDocId;
};

/** The topic node whose files include `download`. */
export const findParentTopic = (
    nodes: VkNode[] | null | undefined,
    download: Pick<DownloadItem, "id" | "vkOwnerId" | "vkDocId">,
): VkNode | null => {
    for (const node of nodes ?? []) {
        if (!node.children) continue;
        if (
            node.vkGroupId &&
            node.vkTopicId &&
            node.children.some((child) => childMatchesDownload(child, download))
        ) {
            return node;
        }
        const found = findParentTopic(node.children, download);
        if (found) return found;
    }
    return null;
};

const normalizeDocUrl = (url?: string): string | null => {
    if (!url) return null;
    const trimmed = url.trim();
    if (trimmed.startsWith("https://")) return trimmed;
    if (/^http:\/\/(?:[a-z0-9-]+\.)?(?:vk\.(?:com|ru)|userapi\.com)\//i.test(trimmed)) {
        return `https://${trimmed.slice("http://".length)}`;
    }
    return null;
};

export const createDocUrlRefresher = (fetchTopic: FetchTopic) => {
    const topics = new Map<string, { at: number; content: Promise<VkNode> }>();

    const readTopic = (token: string, groupId: string, topicId: string, forceRefresh = false) => {
        const key = `${groupId}_${topicId}`;
        const now = Date.now();
        const cached = topics.get(key);
        if (!forceRefresh && cached && now - cached.at < TOPIC_CACHE_MS) {
            return cached.content;
        }

        for (const [k, v] of topics) if (now - v.at >= TOPIC_CACHE_MS) topics.delete(k);
        const content = fetchTopic(token, groupId, topicId);
        topics.set(key, { at: now, content });
        // A failed read is not kept: the next download asks VK again.
        content.catch(() => {
            if (topics.get(key)?.content === content) topics.delete(key);
        });
        return content;
    };

    /**
     * Current link of a VK document, or null when it cannot be found (no token,
     * topic unknown, VK unreachable, file gone from the topic). The caller then
     * keeps the stored link, as before.
     */
    return async (
        token: string,
        tree: VkNode[] | null,
        download: DownloadItem,
        options?: RefreshDocUrlOptions,
    ): Promise<string | null> => {
        if (!token || (!download.id.startsWith("doc_") && !download.vkDocId)) return null;

        let groupId = download.vkGroupId;
        let topicId = download.vkTopicId;
        if (!groupId || !topicId) {
            const parent = findParentTopic(tree, download);
            groupId = parent?.vkGroupId;
            topicId = parent?.vkTopicId;
        }
        if (!groupId || !topicId) return null;

        try {
            const topic = await withTimeout(
                readTopic(token, groupId, topicId, Boolean(options?.forceRefresh)),
                TOPIC_TIMEOUT_MS,
            );
            const matches = (topic.children ?? []).filter((child) =>
                childMatchesDownload(child, download),
            );
            // Prefer signed attachment links (?hash=...&dl=...) over bare text links.
            const best =
                matches.find((child) => child.url && SIGNED_DOC_QUERY.test(child.url)) ??
                matches[0];
            return normalizeDocUrl(best?.url);
        } catch {
            return null;
        }
    };
};
