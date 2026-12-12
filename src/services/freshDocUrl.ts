import { DownloadItem, VkNode } from "../types";

// The signed links of VK documents (`hash`, `dl`) stop working after a while: VK
// then answers with a web page or a 403/404 instead of the file. The catalog is
// kept for days, so the topic is read again right before each download.

type FetchTopic = (token: string, node: VkNode) => Promise<VkNode>;
type DocRef = Pick<DownloadItem, "vkOwnerId" | "vkDocId">;

// "Download all" asks for the files of one topic in a row: one read serves them all.
const TOPIC_CACHE_MS = 5 * 60_000;
// Past this, the stored link is tried rather than leaving the download at 0%.
const TOPIC_TIMEOUT_MS = 20_000;

const SIGNED = /[?&](?:hash|dl)=[^&#]+/i;

const isSameDoc = (node: VkNode, doc: DocRef) =>
  node.type === "file" && !!node.vkDocId &&
  node.vkDocId === doc.vkDocId && node.vkOwnerId === doc.vkOwnerId;

/** The topic listing the document. */
export const findDocTopic = (tree: VkNode[] | null, doc: DocRef): VkNode | null => {
  if (!doc.vkOwnerId || !doc.vkDocId) return null;
  const stack = [...(tree ?? [])];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (!node.children) continue;
    if (node.vkGroupId && node.vkTopicId && node.children.some((c) => isSameDoc(c, doc))) return node;
    for (const child of node.children) if (child.children) stack.push(child);
  }
  return null;
};

export const createFreshDocUrl = (fetchTopic: FetchTopic) => {
  const topics = new Map<string, { at: number; content: Promise<VkNode> }>();

  const readTopic = (token: string, topic: VkNode) => {
    const key = `${topic.vkGroupId}_${topic.vkTopicId}`;
    const now = Date.now();
    const cached = topics.get(key);
    if (cached && now - cached.at < TOPIC_CACHE_MS) return cached.content;
    for (const [k, v] of topics) if (now - v.at >= TOPIC_CACHE_MS) topics.delete(k);
    const content = fetchTopic(token, topic);
    topics.set(key, { at: now, content });
    // A failed read is not kept: the next download asks VK again.
    content.catch(() => {
      if (topics.get(key)?.content === content) topics.delete(key);
    });
    return content;
  };

  /** Current signed link of a document, or null to keep the stored one. */
  return async (token: string, tree: VkNode[] | null, doc: DocRef): Promise<string | null> => {
    const topic = token ? findDocTopic(tree, doc) : null;
    if (!topic) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const content = await Promise.race([
        readTopic(token, topic),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), TOPIC_TIMEOUT_MS); }),
      ]);
      const url = content?.children?.find((c) => isSameDoc(c, doc) && !!c.url && SIGNED.test(c.url))?.url;
      return url ? url.replace(/^http:\/\//i, "https://") : null;
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
};
