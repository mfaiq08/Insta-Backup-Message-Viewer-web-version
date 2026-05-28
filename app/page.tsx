"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowUp, CalendarDays, ImageIcon, Loader2, Search, Upload, Video, Volume2, X } from "lucide-react";
import JSZip from "jszip";
import styles from "./page.module.css";

type IgMedia = { uri?: string };
type IgReaction = { reaction?: string };
type IgMessage = {
  sender_name?: string;
  timestamp_ms: number;
  content?: string;
  photos?: IgMedia[];
  videos?: IgMedia[];
  audio_files?: IgMedia[];
  reactions?: IgReaction[];
};
type MediaKind = "photo" | "video" | "audio";
type MediaSource = { id: string; kind: MediaKind; size?: number; load: () => Promise<Blob> };
type MediaItem = { kind: MediaKind; msgIdx: number; sender: string; time: string; uri: string };
type GallerySort = "date" | "length-asc" | "length-desc";
type FlatItem = { type: "sep"; label: string } | { type: "msg"; msg: IgMessage; msgIdx: number };
type LoadStatus = { active: boolean; message: string; detail?: string };
type ViewerItem = { type: "img" | "video" | "audio"; url: string; msgIdx: number };
type ViewerState = { items: ViewerItem[]; index: number } | null;
type WorkerMessage =
  | { type: "status"; message: string; detail?: string }
  | { type: "done"; messages: IgMessage[]; participants: string[]; jsonCount: number; zipCount: number }
  | { type: "error"; error: string };

const ROW_EST = 58;
const MEDIA_EST = 250;
const AUDIO_EST = 96;
const SEP_EST = 48;
const OVERSCAN = 12;
const GALLERY_BATCH = 80;

const imageExt = /\.(avif|bmp|gif|jpe?g|png|webp)$/i;
const videoExt = /\.(m4v|mov|mp4|webm)$/i;
const audioExt = /\.(aac|m4a|mp3|ogg|opus|wav|webm)$/i;

function fixStr(value?: string) {
  if (!value || typeof value !== "string") return value || "";
  try {
    return decodeURIComponent(escape(value));
  } catch {
    return value;
  }
}

function normalizePath(value: string) {
  return value.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
}

function fileName(value: string) {
  return normalizePath(value).split("/").pop() || normalizePath(value);
}

function mediaTypeFor(path: string): MediaKind | null {
  if (imageExt.test(path)) return "photo";
  if (videoExt.test(path)) return "video";
  if (audioExt.test(path)) return "audio";
  return null;
}

function fmtDate(d: Date) {
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: d.getFullYear() !== now.getFullYear() ? "numeric" : undefined
  });
}

function fmtDateFull(d: Date) {
  return d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
}

function fmtTime(d: Date) {
  return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
}

function sameDay(a: Date, b: Date) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function parsePickedDate(value: string) {
  const parts = value.split("-").map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return null;
  return new Date(parts[0], parts[1] - 1, parts[2]);
}

function estimateHeight(item: FlatItem) {
  if (item.type === "sep") return SEP_EST;
  const message = item.msg;
  if (message.photos?.length || message.videos?.length) return MEDIA_EST;
  if (message.audio_files?.length) return AUDIO_EST;
  return 34 + Math.ceil(fixStr(message.content).length / 36) * 22 + 20;
}

function buildItems(messages: IgMessage[]) {
  const items: FlatItem[] = [];
  let lastDate = "";
  messages.forEach((msg, msgIdx) => {
    const label = fmtDate(new Date(msg.timestamp_ms));
    if (label !== lastDate) {
      items.push({ type: "sep", label });
      lastDate = label;
    }
    items.push({ type: "msg", msg, msgIdx });
  });
  return items;
}

function buildTops(heights: number[]) {
  const tops = new Array<number>(heights.length);
  let y = 12;
  for (let i = 0; i < heights.length; i += 1) {
    tops[i] = y;
    y += heights[i] + 2;
  }
  return { tops, total: y + 20 };
}

function resolveMediaSource(uri: string | undefined, mediaIndex: Map<string, MediaSource>) {
  if (!uri) return null;
  const normalized = normalizePath(uri);
  const withoutRoot = normalized.replace(/^[^/]+\//, "");
  const name = fileName(uri);
  return mediaIndex.get(normalized) || mediaIndex.get(withoutRoot) || mediaIndex.get(name) || null;
}

function parseFilesInWorker(files: File[], onStatus: (status: Omit<LoadStatus, "active">) => void) {
  return new Promise<{ messages: IgMessage[]; participants: string[]; jsonCount: number; zipCount: number }>((resolve, reject) => {
    const worker = new Worker(new URL("./parse-worker.ts", import.meta.url));
    worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
      const message = event.data;
      if (message.type === "status") {
        onStatus({ message: message.message, detail: message.detail });
      } else if (message.type === "done") {
        worker.terminate();
        resolve({
          messages: message.messages,
          participants: message.participants,
          jsonCount: message.jsonCount,
          zipCount: message.zipCount
        });
      } else {
        worker.terminate();
        reject(new Error(message.error));
      }
    };
    worker.onerror = (event) => {
      worker.terminate();
      reject(new Error(event.message || "Backup parser worker failed."));
    };
    worker.postMessage({ files });
  });
}

function addMediaSource(mediaIndex: Map<string, MediaSource>, path: string, source: MediaSource) {
  const normalized = normalizePath(path);
  const withoutRoot = normalized.replace(/^[^/]+\//, "");
  mediaIndex.set(normalized, source);
  mediaIndex.set(withoutRoot, source);
  mediaIndex.set(fileName(path), source);
}

function readMediaDuration(url: string, kind: MediaKind) {
  return new Promise<number>((resolve) => {
    const media = document.createElement(kind === "audio" ? "audio" : "video");
    let settled = false;
    const done = (value: number) => {
      if (settled) return;
      settled = true;
      media.removeAttribute("src");
      media.load();
      resolve(Number.isFinite(value) ? value : 0);
    };
    media.preload = "metadata";
    media.onloadedmetadata = () => done(media.duration || 0);
    media.onerror = () => done(0);
    window.setTimeout(() => done(0), 5000);
    media.src = url;
  });
}

function fmtLength(kind: MediaKind, value: number | undefined) {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return "";
  if (kind === "photo") {
    if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(value / 1024))} KB`;
  }
  const minutes = Math.floor(value / 60);
  const seconds = Math.floor(value % 60).toString().padStart(2, "0");
  return `${minutes}:${seconds}`;
}

export default function Home() {
  const [messages, setMessages] = useState<IgMessage[]>([]);
  const [participants, setParticipants] = useState<string[]>([]);
  const [myUser, setMyUser] = useState("");
  const [mediaIndex, setMediaIndex] = useState<Map<string, MediaSource>>(new Map());
  const [status, setStatus] = useState<LoadStatus>({ active: false, message: "" });
  const [toast, setToast] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchType, setSearchType] = useState<"text" | "date">("text");
  const [query, setQuery] = useState("");
  const [pickedDate, setPickedDate] = useState("");
  const [mediaTab, setMediaTab] = useState<MediaKind>("photo");
  const [galleryKind, setGalleryKind] = useState<MediaKind | null>(null);
  const [viewer, setViewer] = useState<ViewerState>(null);
  const [pendingMsgJump, setPendingMsgJump] = useState<number | null>(null);
  const [highlightedMsgIdx, setHighlightedMsgIdx] = useState<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const blobUrlCache = useRef<Map<string, string>>(new Map());
  const lengthCache = useRef<Map<string, number>>(new Map());

  const items = useMemo(() => buildItems(messages), [messages]);
  const heights = useMemo(() => items.map(estimateHeight), [items]);
  const layout = useMemo(() => buildTops(heights), [heights]);

  const chatName = useMemo(() => {
    const others = participants.filter((name) => name !== myUser);
    return others.join(", ") || myUser || "Chat";
  }, [myUser, participants]);

  const mediaItems = useMemo(() => {
    const grouped: Record<MediaKind, MediaItem[]> = { photo: [], video: [], audio: [] };
    messages.forEach((msg, msgIdx) => {
      const sender = fixStr(msg.sender_name);
      const time = `${fmtDateFull(new Date(msg.timestamp_ms))} · ${fmtTime(new Date(msg.timestamp_ms))}`;
      msg.photos?.forEach((entry) => {
        if (resolveMediaSource(entry.uri, mediaIndex) && entry.uri) grouped.photo.push({ kind: "photo", msgIdx, sender, time, uri: entry.uri });
      });
      msg.videos?.forEach((entry) => {
        if (resolveMediaSource(entry.uri, mediaIndex) && entry.uri) grouped.video.push({ kind: "video", msgIdx, sender, time, uri: entry.uri });
      });
      msg.audio_files?.forEach((entry) => {
        if (resolveMediaSource(entry.uri, mediaIndex) && entry.uri) grouped.audio.push({ kind: "audio", msgIdx, sender, time, uri: entry.uri });
      });
    });
    return grouped;
  }, [mediaIndex, messages]);

  const stats = useMemo(() => ({
    messages: messages.length,
    photos: messages.reduce((sum, msg) => sum + (msg.photos?.length || 0), 0),
    videos: messages.reduce((sum, msg) => sum + (msg.videos?.length || 0), 0),
    audios: messages.reduce((sum, msg) => sum + (msg.audio_files?.length || 0), 0)
  }), [messages]);

  const visibleRange = useMemo(() => {
    const height = viewportRef.current?.clientHeight || 700;
    const bottom = scrollTop + height;
    const pad = OVERSCAN * ROW_EST;
    let first = 0;
    let low = 0;
    let high = items.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (layout.tops[mid] + heights[mid] < scrollTop - pad) low = mid + 1;
      else {
        first = mid;
        high = mid - 1;
      }
    }
    let last = first;
    while (last < items.length - 1 && layout.tops[last + 1] < bottom + pad) last += 1;
    return { first, last };
  }, [heights, items.length, layout.tops, scrollTop]);

  const searchResults = useMemo(() => {
    const value = searchType === "date" ? pickedDate : query.trim();
    if (!value) return [];
    const q = value.toLowerCase();
    const picked = searchType === "date" ? parsePickedDate(value) : null;
    return messages
      .map((msg, index) => ({ msg, index }))
      .filter(({ msg }) => {
        if (searchType === "date") {
          const date = new Date(msg.timestamp_ms);
          return picked ? sameDay(date, picked) : fmtDateFull(date).toLowerCase().includes(q);
        }
        return fixStr(msg.content).toLowerCase().includes(q);
      })
      .slice(0, 250);
  }, [messages, pickedDate, query, searchType]);

  const showToast = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(() => setToast(""), 3200);
  }, []);

  const resetBlobUrls = useCallback(() => {
    blobUrlCache.current.forEach((url) => URL.revokeObjectURL(url));
    blobUrlCache.current.clear();
    lengthCache.current.clear();
  }, []);

  const getMediaUrl = useCallback(async (uri: string | undefined) => {
    const source = resolveMediaSource(uri, mediaIndex);
    if (!source) return null;
    const cached = blobUrlCache.current.get(source.id);
    if (cached) return cached;
    const blob = await source.load();
    const url = URL.createObjectURL(blob);
    blobUrlCache.current.set(source.id, url);
    return url;
  }, [mediaIndex]);

  const getMediaLength = useCallback(async (uri: string | undefined) => {
    const source = resolveMediaSource(uri, mediaIndex);
    if (!source) return 0;
    const cached = lengthCache.current.get(source.id);
    if (cached !== undefined) return cached;
    const value = source.kind === "photo"
      ? source.size || 0
      : await readMediaDuration(await getMediaUrl(uri) || "", source.kind);
    lengthCache.current.set(source.id, value);
    return value;
  }, [getMediaUrl, mediaIndex]);

  const loadExports = useCallback(async (files: FileList | File[]) => {
    const fileArray = Array.from(files);
    if (!fileArray.length) return;
    resetBlobUrls();
    setStatus({ active: true, message: "Reading backup…", detail: `${fileArray.length} file${fileArray.length === 1 ? "" : "s"}` });
    await new Promise((resolve) => window.setTimeout(resolve, 0));

    try {
      const nextMedia = new Map<string, MediaSource>();

      for (const file of fileArray) {
        const lower = file.name.toLowerCase();
        if (lower.endsWith(".zip")) {
          setStatus({ active: true, message: "Indexing ZIP media…", detail: file.name });
          const zip = await JSZip.loadAsync(file);
          const entries = Object.values(zip.files).filter((entry) => !entry.dir);
          const mediaEntries = entries.filter((entry) => mediaTypeFor(entry.name));

          for (const entry of mediaEntries) {
            const kind = mediaTypeFor(entry.name);
            if (!kind) continue;
            addMediaSource(nextMedia, entry.name, {
              id: `zip:${file.name}:${entry.name}`,
              kind,
              size: (entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize,
              load: () => entry.async("blob")
            });
          }
        } else if (mediaTypeFor(file.name)) {
          const kind = mediaTypeFor(file.name);
          if (!kind) continue;
          const path = file.webkitRelativePath || file.name;
          addMediaSource(nextMedia, path, {
            id: `file:${path}:${file.size}:${file.lastModified}`,
            kind,
            size: file.size,
            load: async () => file
          });
        }
      }

      const parsed = await parseFilesInWorker(fileArray, (nextStatus) => {
        setStatus({ active: true, ...nextStatus });
      });
      const allMessages = parsed.messages;
      const nextParticipants = parsed.participants;

      setStatus({ active: true, message: "Building chat…", detail: `${allMessages.length.toLocaleString()} messages` });
      allMessages.sort((a, b) => a.timestamp_ms - b.timestamp_ms);
      setMessages(allMessages);
      setParticipants(nextParticipants);
      setMyUser(nextParticipants.length > 1 ? nextParticipants[1] : nextParticipants[0] || "");
      setMediaIndex(nextMedia);
      setSearchOpen(false);
      setQuery("");
      setPickedDate("");
      setGalleryKind(null);
      setScrollTop(0);
      requestAnimationFrame(() => {
        if (viewportRef.current) viewportRef.current.scrollTop = 0;
      });
      if (!parsed.jsonCount) showToast(parsed.zipCount ? "No Instagram message JSON files found in the ZIP." : "No message JSON files selected.");
      else if (!allMessages.length) showToast("No messages found in the selected export.");
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Could not parse the selected backup.");
    } finally {
      setStatus({ active: false, message: "" });
    }
  }, [resetBlobUrls, showToast]);

  useEffect(() => () => resetBlobUrls(), [resetBlobUrls]);

  useEffect(() => {
    if (searchOpen) inputRef.current?.focus();
  }, [searchOpen, searchType]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (viewer) setViewer(null);
        else if (searchOpen) setSearchOpen(false);
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setSearchOpen(true);
      }
      if (viewer && event.key === "ArrowLeft") {
        setViewer((current) => current && { ...current, index: Math.max(0, current.index - 1) });
      }
      if (viewer && event.key === "ArrowRight") {
        setViewer((current) => current && { ...current, index: Math.min(current.items.length - 1, current.index + 1) });
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [searchOpen, viewer]);

  const jumpToMsg = useCallback((msgIdx: number) => {
    const itemIdx = items.findIndex((item) => item.type === "msg" && item.msgIdx === msgIdx);
    if (itemIdx < 0 || !viewportRef.current) return;
    viewportRef.current.scrollTop = Math.max(0, layout.tops[itemIdx] - viewportRef.current.clientHeight / 2 + heights[itemIdx] / 2);
    setHighlightedMsgIdx(msgIdx);
    window.setTimeout(() => setHighlightedMsgIdx((current) => current === msgIdx ? null : current), 2400);
  }, [heights, items, layout.tops]);

  useEffect(() => {
    if (pendingMsgJump === null || galleryKind || !viewportRef.current) return;
    jumpToMsg(pendingMsgJump);
    setPendingMsgJump(null);
  }, [galleryKind, jumpToMsg, pendingMsgJump]);

  const openGallery = (kind: MediaKind) => {
    setMediaTab(kind);
    setGalleryKind(kind);
    if (!mediaItems[kind].length) showToast(`No ${kind === "audio" ? "voice notes" : `${kind}s`} found`);
  };

  const hasChat = messages.length > 0;
  const visibleItems = [];
  for (let i = visibleRange.first; i <= visibleRange.last; i += 1) {
    if (items[i]) visibleItems.push({ item: items[i], index: i });
  }

  return (
    <main className={styles.root}>
      <aside className={styles.sidebar}>
        <div className={styles.sidebarHeader}>
          <h1>Instagram</h1>
          <label className={styles.smallUpload}>
            <Upload size={15} />
            Upload
            <input type="file" accept=".zip,.json,image/*,video/*,audio/*" multiple onChange={(e) => e.target.files && loadExports(e.target.files)} />
          </label>
        </div>

        {hasChat ? (
          <div className={styles.convInfo}>
            <div className={styles.avatar}>{chatName.charAt(0).toUpperCase()}</div>
            <div className={styles.convName}>{chatName}</div>
            <label className={styles.mePicker}>
              <span>My messages as</span>
              <select value={myUser} onChange={(e) => setMyUser(e.target.value)}>
                {participants.map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
            </label>
            <div className={styles.stats}>
              <span><strong>{stats.messages.toLocaleString()}</strong> msgs</span>
              <span><strong>{stats.photos}</strong> photos</span>
              <span><strong>{stats.videos}</strong> videos</span>
              <span><strong>{stats.audios}</strong> voice</span>
            </div>
            <div className={styles.mediaTitle}>Shared Media</div>
            <div className={styles.mediaTabs}>
              <button className={mediaTab === "photo" ? styles.on : ""} onClick={() => openGallery("photo")}><ImageIcon size={14} /> Photos</button>
              <button className={mediaTab === "video" ? styles.on : ""} onClick={() => openGallery("video")}><Video size={14} /> Videos</button>
              <button className={mediaTab === "audio" ? styles.on : ""} onClick={() => openGallery("audio")}><Volume2 size={14} /> Voice</button>
            </div>
            <div className={styles.sidebarMediaActions}>
              <button onClick={() => openGallery("photo")}><span>Image Gallery</span><strong>{mediaItems.photo.length}</strong></button>
              <button onClick={() => openGallery("video")}><span>Video Gallery</span><strong>{mediaItems.video.length}</strong></button>
              <button onClick={() => openGallery("audio")}><span>Voice Gallery</span><strong>{mediaItems.audio.length}</strong></button>
            </div>
          </div>
        ) : (
          <div className={styles.sidebarEmpty}>Upload an Instagram export ZIP or message JSON files to get started.</div>
        )}
      </aside>

      <section className={styles.chatPanel}>
        {hasChat && galleryKind ? (
          <GalleryView
            kind={galleryKind}
            items={mediaItems[galleryKind]}
            getMediaUrl={getMediaUrl}
            getMediaLength={getMediaLength}
            onBack={() => setGalleryKind(null)}
            onOpenViewer={(nextViewer) => setViewer(nextViewer)}
          />
        ) : hasChat ? (
          <>
            <header className={styles.chatHeader}>
              <div className={styles.headerAvatar}>{chatName.charAt(0).toUpperCase()}</div>
              <div className={styles.headerInfo}>
                <div>{chatName}</div>
                <span>{stats.messages.toLocaleString()} messages</span>
              </div>
              <button className={styles.iconBtn} onClick={() => setSearchOpen((open) => !open)} title="Search">
                <Search size={18} />
              </button>
            </header>
            {searchOpen && (
              <div className={styles.searchWrap}>
                {searchType === "text" ? (
                  <input ref={inputRef} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search messages" />
                ) : (
                  <input ref={inputRef} type="date" value={pickedDate} onChange={(e) => setPickedDate(e.target.value)} />
                )}
                <button className={searchType === "text" ? styles.chipOn : ""} onClick={() => setSearchType("text")}>Text</button>
                <button className={searchType === "date" ? styles.chipOn : ""} onClick={() => setSearchType("date")}><CalendarDays size={13} /> Date</button>
              </div>
            )}
            {searchOpen && (query || pickedDate) && (
              <div className={styles.searchDrop}>
                <div className={styles.searchCount}>{searchResults.length} matching message{searchResults.length === 1 ? "" : "s"}</div>
                {searchResults.map(({ msg, index }) => (
                  <button key={index} className={styles.searchItem} onClick={() => { setSearchOpen(false); jumpToMsg(index); }}>
                    <span>{fmtDateFull(new Date(msg.timestamp_ms))} · {fixStr(msg.sender_name)}</span>
                    <strong>{fixStr(msg.content) || (msg.photos ? "[Photo]" : msg.videos ? "[Video]" : msg.audio_files ? "[Voice]" : "[Media]")}</strong>
                  </button>
                ))}
                {!searchResults.length && <div className={styles.searchEmpty}>No results found</div>}
              </div>
            )}
            <div className={styles.viewport} ref={viewportRef} onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}>
              <div className={styles.spacer} style={{ height: layout.total }}>
                {visibleItems.map(({ item, index }) => (
                  <div key={index} className={styles.row} style={{ top: layout.tops[index], minHeight: heights[index] }}>
                    {item.type === "sep" ? (
                      <div className={styles.daySep}><span>{item.label}</span></div>
                    ) : (
                      <MessageRow
                        message={item.msg}
                        msgIdx={item.msgIdx}
                        highlighted={highlightedMsgIdx === item.msgIdx}
                        out={fixStr(item.msg.sender_name) === myUser}
                        group={participants.length > 2}
                        getMediaUrl={getMediaUrl}
                        onOpenViewer={(nextViewer) => setViewer(nextViewer)}
                      />
                    )}
                  </div>
                ))}
              </div>
            </div>
            <button className={`${styles.jumpTop} ${scrollTop > 600 ? styles.show : ""}`} onClick={() => viewportRef.current?.scrollTo({ top: 0, behavior: "smooth" })}>
              <ArrowUp size={16} />
            </button>
          </>
        ) : (
          <div className={styles.welcome}>
            <div className={styles.logo}>Instagram</div>
            <p>Load your Instagram message backup to view conversations, photos, videos, and voice notes. Your files stay in this browser tab.</p>
            <label className={styles.uploadBox}>
              <Upload size={22} />
              Upload ZIP or JSON
              <input type="file" accept=".zip,.json,image/*,video/*,audio/*" multiple onChange={(e) => e.target.files && loadExports(e.target.files)} />
            </label>
          </div>
        )}
      </section>

      {viewer && (
        <div className={styles.viewer} onClick={(e) => e.target === e.currentTarget && setViewer(null)}>
          <button className={styles.viewerClose} onClick={() => setViewer(null)}><X size={22} /></button>
          {viewer.items[viewer.index]?.type === "img" && <img src={viewer.items[viewer.index].url} alt="" />}
          {viewer.items[viewer.index]?.type === "video" && <video src={viewer.items[viewer.index].url} controls playsInline autoPlay />}
          {viewer.items[viewer.index]?.type === "audio" && (
            <div className={styles.viewerAudio}>
              <Volume2 size={28} />
              <audio src={viewer.items[viewer.index].url} controls autoPlay />
            </div>
          )}
          <div className={styles.viewerNav}>
            <button onClick={() => setViewer((current) => current && { ...current, index: Math.max(0, current.index - 1) })}>Prev</button>
            <button onClick={() => {
              const target = viewer.items[viewer.index]?.msgIdx;
              setViewer(null);
              setGalleryKind(null);
              if (typeof target === "number") setPendingMsgJump(target);
            }}>Go to message</button>
            <button onClick={() => setViewer((current) => current && { ...current, index: Math.min(current.items.length - 1, current.index + 1) })}>Next</button>
          </div>
        </div>
      )}

      {status.active && (
        <div className={styles.loader}>
          <Loader2 className={styles.spin} size={42} />
          <div>{status.message}</div>
          {status.detail && <span>{status.detail}</span>}
        </div>
      )}
      {toast && <div className={styles.toast}>{toast}</div>}
    </main>
  );
}

function MessageRow({
  message,
  msgIdx,
  highlighted,
  out,
  group,
  getMediaUrl,
  onOpenViewer
}: {
  message: IgMessage;
  msgIdx: number;
  highlighted: boolean;
  out: boolean;
  group: boolean;
  getMediaUrl: (uri: string | undefined) => Promise<string | null>;
  onOpenViewer: (viewer: ViewerState) => void;
}) {
  const time = fmtTime(new Date(message.timestamp_ms));
  const reaction = fixStr(message.reactions?.[0]?.reaction || "");
  const photos = useMediaUrls(message.photos?.map((entry) => entry.uri), getMediaUrl);
  const videos = useMediaUrls(message.videos?.map((entry) => entry.uri), getMediaUrl);
  const audios = useMediaUrls(message.audio_files?.map((entry) => entry.uri), getMediaUrl);

  return (
    <div className={`${styles.messageWrap} ${out ? styles.out : styles.in} ${highlighted ? styles.messageHighlight : ""}`}>
      {!out && group && <div className={styles.sender}>{fixStr(message.sender_name)}</div>}
      {photos?.length ? photos.map((url, index) => (
        <div className={styles.messageMedia} key={url}>
          <button className={styles.photoBubble} onClick={() => onOpenViewer({ items: photos.map((photo) => ({ type: "img", url: photo, msgIdx })), index })}>
            <img src={url} alt="" loading="lazy" />
            {reaction && <span className={styles.reaction}>{reaction}</span>}
          </button>
          <div className={styles.timestamp}>{time}</div>
        </div>
      )) : videos?.length ? videos.map((url) => (
        <div className={styles.messageMedia} key={url}>
          <button className={styles.videoBubble} onClick={() => onOpenViewer({ items: videos.map((video) => ({ type: "video", url: video, msgIdx })), index: videos.indexOf(url) })}>
            <VideoPreview url={url} />
          </button>
          <div className={styles.timestamp}>{time}</div>
        </div>
      )) : audios?.length ? audios.map((url) => (
        <div className={styles.messageMedia} key={url}>
          <button className={styles.audioBubble} onClick={() => onOpenViewer({ items: audios.map((audio) => ({ type: "audio", url: audio, msgIdx })), index: audios.indexOf(url) })}>
            <Volume2 size={18} />
            <span>Voice note</span>
          </button>
          <div className={styles.timestamp}>{time}</div>
        </div>
      )) : (
        <>
          <div className={styles.bubble}>
            {fixStr(message.content)}
            {reaction && <span className={styles.reaction}>{reaction}</span>}
          </div>
          <div className={styles.timestamp}>{time}</div>
        </>
      )}
    </div>
  );
}

function GalleryView({
  kind,
  items,
  getMediaUrl,
  getMediaLength,
  onBack,
  onOpenViewer
}: {
  kind: MediaKind;
  items: MediaItem[];
  getMediaUrl: (uri: string | undefined) => Promise<string | null>;
  getMediaLength: (uri: string | undefined) => Promise<number>;
  onBack: () => void;
  onOpenViewer: (viewer: ViewerState) => void;
}) {
  const title = kind === "photo" ? "Image Gallery" : kind === "video" ? "Video Gallery" : "Voice Gallery";
  const [sort, setSort] = useState<GallerySort>("date");
  const [visibleCount, setVisibleCount] = useState(GALLERY_BATCH);
  const [lengths, setLengths] = useState<Map<string, number>>(new Map());
  const [sorting, setSorting] = useState(false);

  useEffect(() => {
    setSort("date");
    setVisibleCount(GALLERY_BATCH);
    setLengths(new Map());
  }, [kind, items]);

  useEffect(() => {
    let cancelled = false;
    if (sort === "date") {
      setSorting(false);
      return;
    }

    const missing = items.filter((item) => !lengths.has(item.uri));
    if (!missing.length) {
      setSorting(false);
      return;
    }

    setSorting(true);
    (async () => {
      const next = new Map(lengths);
      for (let i = 0; i < missing.length; i += 6) {
        const chunk = missing.slice(i, i + 6);
        const values = await Promise.all(chunk.map((item) => getMediaLength(item.uri)));
        chunk.forEach((item, index) => next.set(item.uri, values[index]));
        if (cancelled) return;
        setLengths(new Map(next));
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      }
      if (!cancelled) setSorting(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [getMediaLength, items, lengths, sort]);

  const sortedItems = useMemo(() => {
    if (sort === "date") return items;
    const dir = sort === "length-asc" ? 1 : -1;
    return [...items].sort((a, b) => ((lengths.get(a.uri) || 0) - (lengths.get(b.uri) || 0)) * dir);
  }, [items, lengths, sort]);

  const visibleItems = sortedItems.slice(0, visibleCount);

  return (
    <section className={styles.galleryView}>
      <header className={styles.galleryHeader}>
        <button className={styles.backBtn} onClick={onBack}>
          <ArrowLeft size={18} />
          Back
        </button>
        <div>
          <h2>{title}</h2>
          <span>{items.length.toLocaleString()} item{items.length === 1 ? "" : "s"}</span>
        </div>
        <div className={styles.gallerySort}>
          <label>
            Sort by
            <select value={sort} onChange={(event) => {
              setVisibleCount(GALLERY_BATCH);
              setSort(event.target.value as GallerySort);
            }}>
              <option value="date">Date</option>
              <option value="length-asc">Length ascending</option>
              <option value="length-desc">Length descending</option>
            </select>
          </label>
          {sorting && <span>Indexing lengths...</span>}
        </div>
      </header>
      {items.length ? (
        <div className={`${styles.galleryGrid} ${kind === "audio" ? styles.audioGalleryGrid : ""}`}>
          {visibleItems.map((item, index) => (
            <MediaCard
              key={`${item.uri}-${index}`}
              item={item}
              getMediaUrl={getMediaUrl}
              length={lengths.get(item.uri)}
              variant="gallery"
              onOpen={async () => {
                const galleryItems = await Promise.all(
                  visibleItems.map(async (media) => {
                    const url = await getMediaUrl(media.uri);
                    const type = item.kind === "photo" ? "img" as const : item.kind;
                    return url ? { type, url, msgIdx: media.msgIdx } : null;
                  })
                );
                onOpenViewer({ items: galleryItems.filter(Boolean) as ViewerItem[], index });
              }}
            />
          ))}
          {visibleCount < sortedItems.length && (
            <button className={styles.loadMore} onClick={() => setVisibleCount((count) => count + GALLERY_BATCH)}>
              Load more
            </button>
          )}
        </div>
      ) : (
        <div className={styles.galleryEmpty}>No {kind === "audio" ? "voice notes" : `${kind}s`} found</div>
      )}
    </section>
  );
}

function MediaCard({
  item,
  getMediaUrl,
  onOpen,
  length,
  variant = "sidebar"
}: {
  item: MediaItem;
  getMediaUrl: (uri: string | undefined) => Promise<string | null>;
  onOpen: () => void | Promise<void>;
  length?: number;
  variant?: "sidebar" | "gallery";
}) {
  const [url] = useMediaUrls([item.uri], getMediaUrl);
  const thumbnail = useVideoThumbnail(item.kind === "video" ? url : undefined);
  const lengthLabel = fmtLength(item.kind, length);

  return (
    <button className={`${styles.mediaCard} ${variant === "gallery" ? styles.galleryCard : ""}`} onClick={() => void onOpen()}>
      {item.kind === "photo" && url && <img src={url} alt="" loading="lazy" />}
      {item.kind === "photo" && !url && <span><ImageIcon size={20} /> Photo</span>}
      {item.kind === "video" && thumbnail && (
        <>
          <img src={thumbnail} alt="" loading="lazy" />
          <span className={styles.playBadge}><Video size={18} /></span>
        </>
      )}
      {item.kind === "video" && !thumbnail && <span><Video size={22} /> Video</span>}
      {item.kind === "audio" && <span><Volume2 size={18} /> {item.sender}<small>{lengthLabel || item.time}</small></span>}
      {lengthLabel && item.kind !== "audio" && <em className={styles.lengthBadge}>{lengthLabel}</em>}
    </button>
  );
}

function VideoPreview({ url }: { url: string }) {
  const thumbnail = useVideoThumbnail(url);

  return (
    <>
      {thumbnail ? <img src={thumbnail} alt="" loading="lazy" /> : <span><Video size={24} /> Video</span>}
      <span className={styles.playBadge}><Video size={18} /></span>
    </>
  );
}

function useMediaUrls(uris: (string | undefined)[] | undefined, getMediaUrl: (uri: string | undefined) => Promise<string | null>) {
  const key = useMemo(() => (uris || []).filter(Boolean).join("|"), [uris]);
  const [urls, setUrls] = useState<string[]>([]);

  useEffect(() => {
    let alive = true;
    const nextUris = key ? key.split("|") : [];
    if (!nextUris.length) {
      setUrls([]);
      return;
    }

    Promise.all(nextUris.map((uri) => getMediaUrl(uri))).then((resolved) => {
      if (alive) setUrls(resolved.filter(Boolean) as string[]);
    });

    return () => {
      alive = false;
    };
  }, [getMediaUrl, key]);

  return urls;
}

function useVideoThumbnail(url: string | undefined) {
  const [thumbnail, setThumbnail] = useState<string | null>(null);

  useEffect(() => {
    if (!url) {
      setThumbnail(null);
      return;
    }

    let cancelled = false;
    let didCapture = false;
    const video = document.createElement("video");
    video.preload = "auto";
    video.muted = true;
    video.playsInline = true;
    video.src = url;

    const cleanup = () => {
      video.removeAttribute("src");
      video.load();
    };

    const capture = () => {
      if (cancelled || didCapture || !video.videoWidth || !video.videoHeight) return;
      didCapture = true;
      const canvas = document.createElement("canvas");
      const width = 360;
      const height = Math.max(1, Math.round((video.videoHeight / video.videoWidth) * width));
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d")?.drawImage(video, 0, 0, width, height);
      if (!cancelled) setThumbnail(canvas.toDataURL("image/jpeg", 0.72));
    };

    video.addEventListener("seeked", capture, { once: true });
    video.addEventListener("loadeddata", () => {
      window.setTimeout(() => {
        capture();
      }, 450);
    }, { once: true });
    video.addEventListener("loadedmetadata", () => {
      try {
        video.currentTime = Math.min(0.35, Math.max(0, (video.duration || 1) / 8));
      } catch {
        capture();
      }
    }, { once: true });

    return () => {
      cancelled = true;
      cleanup();
    };
  }, [url]);

  return thumbnail;
}
