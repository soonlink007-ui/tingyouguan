import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** One resolved YouTube program: metadata + the cloud-side audio stream plan. */
export const programs = sqliteTable("programs", {
  videoId: text("video_id").primaryKey(),
  title: text("title").notNull(),
  author: text("author").notNull(),
  // YouTube channel id (UC…) of the author, for 频道收藏; '' when unknown.
  authorId: text("author_id").notNull().default(""),
  // Publish time, unix seconds; 0 when unknown.
  published: integer("published").notNull().default(0),
  durationSec: integer("duration_sec").notNull(),
  bitrate: integer("bitrate").notNull(),
  instance: text("instance").notNull(),
  // Signed googlevideo URL for the lowest-bitrate AAC stream. Expires in a
  // few hours; re-resolved through an Invidious instance when a fetch fails.
  streamUrl: text("stream_url").notNull(),
  clen: integer("clen").notNull(),
  aot: integer("aot").notNull(),
  sfi: integer("sfi").notNull(),
  channels: integer("channels").notNull(),
  // JSON array of {start,end,startSec,durationSec} byte/time ranges.
  // Scheme 2 boundaries: first segment ~30s, second ~3min, then ~5min each.
  segmentsJson: text("segments_json").notNull(),
  // Segment-boundary scheme version. 1 = old ~60s segments, 2 = 30s/3min/5min.
  // Rows from an older scheme are re-resolved instead of played as-is.
  scheme: integer("scheme").notNull().default(1),
  // Program cover image, fetched server-side and stored in this space's blobs.
  coverBlobKey: text("cover_blob_key").notNull().default(""),
  // JSON array of Invidious storyboard specs ({templateUrl,width,height,count,
  // interval,storyboardWidth,storyboardHeight,storyboardCount}) for frame capture.
  storyboardsJson: text("storyboards_json").notNull().default("[]"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  // First downloaded / last listened-to time. Cached audio + cover are kept
  // for reuse; when the cache exceeds the user's limits (settings), the
  // earliest downloaded programs' cached data is cleared first.
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** User settings (key/value): cache limits editable from the gear panel. */
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

/** Audio segments already downloaded cloud-side, remuxed to ADTS, in blobs. */
export const preparedSegments = sqliteTable(
  "prepared_segments",
  {
    videoId: text("video_id").notNull(),
    segmentIndex: integer("segment_index").notNull(),
    blobKey: text("blob_key").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [primaryKey({ columns: [table.videoId, table.segmentIndex] })],
);

/** 节目分类（文件夹）: user-named groups inside 节目收藏, nestable like
 *  folders (parent_id 0 = top level; a category can hold subcategories and
 *  programs side by side). A favorite program belongs to at most one
 *  category; category_id 0 = 未分类 (loose at the top level of 节目收藏). */
export const categories = sqliteTable("categories", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  parentId: integer("parent_id").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** Programs the user收藏ed （节目收藏）: one row per program. Metadata is
 *  copied at收藏 time so the list renders without re-resolving. */
export const favoritePrograms = sqliteTable("favorite_programs", {
  videoId: text("video_id").primaryKey(),
  title: text("title").notNull(),
  author: text("author").notNull().default(""),
  authorId: text("author_id").notNull().default(""),
  durationSec: integer("duration_sec").notNull().default(0),
  // Publish time, unix seconds; 0 when unknown.
  published: integer("published").notNull().default(0),
  // 节目分类 id; 0 = 未分类.
  categoryId: integer("category_id").notNull().default(0),
  addedAt: integer("added_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** Channels the user收藏ed （频道收藏）: one row per channel. v6.2 起
 *  频道当分类文件夹处理：name 是油管真名（不改），displayName 是
 *  用户在听油管里改的显示名（'' = 用真名）；parentCategoryId 是
 *  这个频道文件夹放在哪个节目分类下面（0 = 频道收藏顶层，不放在
 *  任何分类下面；>0 时在那个分类里也能看到这个频道文件夹）。 */
export const favoriteChannels = sqliteTable("favorite_channels", {
  channelId: text("channel_id").primaryKey(),
  name: text("name").notNull(),
  displayName: text("display_name").notNull().default(""),
  parentCategoryId: integer("parent_category_id").notNull().default(0),
  // Channel avatar fetched server-side into blobs; '' when not fetched.
  avatarBlobKey: text("avatar_blob_key").notNull().default(""),
  addedAt: integer("added_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** AI推荐记录：Muse 在后台为用户找的节目，一档一行。节目本身同时进
 *  favorite_programs 并放在最外层「AI推荐」分类里；这张表记推荐理由、
 *  添加时间和用户看过没有（seen_at 为空 = 还没看，主界面信息行提醒）。
 *  用户取消收藏后记录保留，避免同一档节目被反复推荐。 */
export const aiRecommendations = sqliteTable("ai_recommendations", {
  videoId: text("video_id").primaryKey(),
  title: text("title").notNull(),
  author: text("author").notNull().default(""),
  // 为什么推荐这档（一句话，显示在节目行下面）。
  reason: text("reason").notNull().default(""),
  addedAt: integer("added_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  seenAt: integer("seen_at", { mode: "timestamp_ms" }),
});

/** 聊天气泡里的对话记录：用户在空间小窗口里跟 Muse 说的话和 Muse 的
 *  回复，一行一条。role: user = 用户发的，muse = Muse 回复的，
 *  system = 空间自己的提示（如消息没送到）。用户消息发出后由后台 agent
 *  任务处理，回复经 appendChatReply 写回这里，界面轮询显示。 */
export const chatMessages = sqliteTable("chat_messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  role: text("role", { enum: ["user", "muse", "system"] }).notNull(),
  content: text("content").notNull(),
  // v6.6 一键拷贝：「发聊天息屏听」备好清单的回复带一段现成的
  // 指令文字（写清备好了哪些节目），界面在这条回复下面显示
  // 「一键拷贝」按钮，点一下拷到剪贴板，用户回 Muse 聊天室
  // 粘贴发送，当前聊天的 Muse 逐档发节目名+附件。普通消息为空。
  copyText: text("copy_text").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** 最近播放：真实播放过的节目，一档一行，同一档只保留最近一次播放
 *  时间。界面在声音真正开始播放时经 recordPlayback 写入；元数据抄
 *  一份在这里，节目缓存被清掉后最近播放列表照样能显示、能再播。
 *  v4.1 建表时用已有的边播边下任务（download_jobs kind=playback，
 *  点播放时才入队）初始化，播放时间用任务创建时间，不编造。 */
export const playHistory = sqliteTable("play_history", {
  videoId: text("video_id").primaryKey(),
  title: text("title").notNull(),
  author: text("author").notNull().default(""),
  authorId: text("author_id").notNull().default(""),
  durationSec: integer("duration_sec").notNull().default(0),
  // Publish time, unix seconds; 0 when unknown.
  published: integer("published").notNull().default(0),
  // 最近一次开始播放的时间。
  playedAt: integer("played_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** 旧版（5.1/5.2）「已存手机本地」标记表，5.4 起停用：节目音频
 *  只存云端整档/片段，播放时备一份到手机内存，不落盘存手机本地
 *  存储。表保留不删（避免破坏性迁移），旧标记被忽略、不影响播
 *  放/百分比/队列；界面打开时清理旧版 IndexedDB 音频并清对应
 *  标记（clearStoredLocallyMark）。 */
export const localStoredPrograms = sqliteTable("local_stored_programs", {
  videoId: text("video_id").primaryKey(),
  title: text("title").notNull().default(""),
  author: text("author").notNull().default(""),
  authorId: text("author_id").notNull().default(""),
  durationSec: integer("duration_sec").notNull().default(0),
  sizeBytes: integer("size_bytes").notNull().default(0),
  // 存到手机本地的时间（界面传的存入时刻，自动清理按最早存入排队）。
  storedAt: integer("stored_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** Recently entered program links, for input autocomplete suggestions. */
export const recentLinks = sqliteTable("recent_links", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  url: text("url").notNull().unique(),
  videoId: text("video_id").notNull(),
  title: text("title").notNull(),
  usedAt: integer("used_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** 云端后台下载队列：用户点播放（边播边下全部剩余段）、预下载或
 *  下载整档后在这里排队，服务端
 *  （后台 agent 任务 + 每 2 分钟的空间自带定时推进 + 空间开着时
 *  界面顺手推进）逐段把音频取进缓存。关掉空间、手机离线也不停，
 *  重开空间看这里的 done/total 百分比。kind: playback = 点播放自动
 *  加入边播边下（队列优先），predownload = 预下载到缓存，whole =
 *  下载整档先补齐分段（拼文件存手机仍要在界面里点）。
 *  status: queued 排队（含某轮取不到段、退避后持续重试）/ running
 *  正在下 / done 全部下完 / failed 确定性失败（可重点）/
 *  cancelled 用户停止。 */
export const downloadJobs = sqliteTable("download_jobs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  videoId: text("video_id").notNull(),
  title: text("title").notNull().default(""),
  kind: text("kind", { enum: ["predownload", "whole", "playback"] })
    .notNull()
    .default("predownload"),
  status: text("status", {
    enum: ["queued", "running", "done", "failed", "cancelled"],
  })
    .notNull()
    .default("queued"),
  totalSegments: integer("total_segments").notNull().default(0),
  doneSegments: integer("done_segments").notNull().default(0),
  message: text("message").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
