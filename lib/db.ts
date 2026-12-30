import "server-only";
import { createClient, type Client } from "@libsql/client";
import fs from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import { hashPassword } from "./passwords";
import { looksLikeHTML, looksLikeWrappedMarkdown, renderMarkdown } from "./markdown";
import { hyphenateMarkdown, hyphenateWrappedMarkdown } from "./dash";
import { JACHUI_TO_HYANG_2026_11 } from "./moved-articles";

/**
 * 글 날짜를 "YYYY-MM-DD" 로. 머리말에 따옴표 없이 date: 2025-10-21 로 적으면
 * gray-matter 가 Date 로 읽어 String() 이 "Tue Oct 21 2025 …" 가 되고,
 * 목록 정렬(date DESC)에서 맨 위로 올라간다 (2026-11-16 자취 장).
 */
function toIsoDate(v: unknown): string {
  if (v instanceof Date && !isNaN(v.getTime())) return v.toISOString().slice(0, 10);
  const s = String(v ?? "1970-01-01").trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s;
  const d = new Date(s);
  if (!isNaN(d.getTime())) {
    // "Tue Oct 21 2025 09:00:00 GMT+0900" — 한국 시각의 날짜를 쓴다
    return new Date(d.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
  }
  return s;
}

let _client: Client | null = null;
let _initPromise: Promise<void> | null = null;

/** 잠깐 끊긴 연결인지 — 이런 오류는 한 번 더 해 보면 대개 된다 */
function isTransient(e: unknown): boolean {
  const s = String((e as { cause?: unknown })?.cause ?? e ?? "");
  return (
    s.includes("UND_ERR_SOCKET") ||
    s.includes("ETIMEDOUT") ||
    s.includes("ECONNRESET") ||
    s.includes("other side closed") ||
    s.includes("fetch failed")
  );
}

/** execute/batch 가 잠깐 끊겨 실패하면 조금 쉬었다 두 번까지 다시 해 본다. */
function withRetry(client: Client): Client {
  const wrap = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      let last: unknown;
      for (let i = 0; i < 3; i++) {
        try {
          return await fn(...a);
        } catch (e) {
          if (!isTransient(e)) throw e;
          last = e;
          await new Promise((r) => setTimeout(r, 150 * (i + 1)));
        }
      }
      throw last;
    };
  const c = client as unknown as Record<string, unknown>;
  const execute = client.execute.bind(client);
  const batch = client.batch.bind(client);
  const executeMultiple = client.executeMultiple.bind(client);
  c.execute = wrap(execute as (...a: unknown[]) => Promise<unknown>);
  c.batch = wrap(batch as (...a: unknown[]) => Promise<unknown>);
  c.executeMultiple = wrap(executeMultiple as (...a: unknown[]) => Promise<unknown>);
  return client;
}

function makeClient(): Client {
  const url = process.env.TURSO_DATABASE_URL;
  const authToken = process.env.TURSO_AUTH_TOKEN;

  if (url && url.startsWith("libsql://")) {
    return withRetry(createClient({ url, authToken }));
  }

  // 로컬 개발 — 파일 SQLite (file URI는 // 두 개 + 절대 경로)
  const dataDir = path.join(process.cwd(), "data");
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.resolve(dataDir, "yeongga.db");
  return createClient({ url: `file://${dbPath}` });
}

/** 마이그레이션 가드 — 한 번 실행된 작업은 키로 기록해 두 번 실행 안 함 */
/** 이미 끝낸 작업 키를 한 번에 읽어 담아 둔다.
 *  예전에는 작업마다 한 번씩(예순 번 넘게) 데이터베이스를 물어보느라
 *  서버가 처음 깨어날 때 몇 초씩 걸렸다. 이제 한 번만 읽는다. */
let _doneKeys: Set<string> | null = null;

async function loadMigrationKeys(client: Client): Promise<void> {
  try {
    const r = await client.execute("SELECT key FROM migrations_log");
    _doneKeys = new Set(r.rows.map((row) => String((row as unknown as { key: unknown }).key)));
  } catch (e) {
    // 표가 아직 없는 새 데이터베이스만 빈 것으로 본다.
    // 그 밖의 오류는 그대로 올려, 끝난 작업을 다시 돌리는 일이 없게 한다.
    if (String(e).includes("no such table")) {
      _doneKeys = new Set();
      return;
    }
    throw e;
  }
}

async function hasMigration(client: Client, key: string): Promise<boolean> {
  if (_doneKeys) return _doneKeys.has(key);
  await loadMigrationKeys(client);
  return _doneKeys!.has(key);
}

async function markMigration(client: Client, key: string): Promise<void> {
  await client.execute({
    sql: "INSERT OR IGNORE INTO migrations_log (key, run_at) VALUES (?, CURRENT_TIMESTAMP)",
    args: [key],
  });
  _doneKeys?.add(key);
}

/**
 * 운영 DB 에서 빠진 글을 파일에서 되살린다. 대상은 반드시 명시 목록으로 한정한다 —
 * seeded_deletions 를 넓게 지우면 일부러 내린 글까지 되살아난다(2026-09 사례).
 * 이미 있으면 건드리지 않고, 넣은 뒤 본문·태그는 refreshArticlesFromFiles 로 맞춘다.
 */
async function restoreArticlesFromFiles(
  client: Client,
  slugs: [chapter: string, slug: string][]
): Promise<void> {
  for (const [chapter, slug] of slugs) {
    const filePath = path.join(process.cwd(), "content", "articles", chapter, `${slug}.md`);
    if (!fs.existsSync(filePath)) continue;
    const { data } = matter(fs.readFileSync(filePath, "utf8"));
    const v = String(data.visibility ?? "public").toLowerCase();
    const visibility =
      v === "members-only" || v === "members" || v === "private" ? "members-only" : "public";
    await client.execute({
      sql: "DELETE FROM seeded_deletions WHERE chapter = ? AND slug = ?",
      args: [chapter, slug],
    });
    await client.execute({
      sql: `INSERT OR IGNORE INTO articles
              (chapter, slug, title, subtitle, author, excerpt, cover, date, visibility, body)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '')`,
      args: [
        chapter,
        slug,
        String(data.title ?? slug),
        data.subtitle ? String(data.subtitle) : null,
        data.author ? String(data.author) : null,
        data.excerpt ? String(data.excerpt) : null,
        data.cover ? String(data.cover) : null,
        toIsoDate(data.date),
        visibility,
      ],
    });
  }
  await refreshArticlesFromFiles(client, slugs);
}

/**
 * 고친 글 몇 편만 파일에서 다시 읽어 DB 행을 덮어쓴다.
 * 시더(seedKey)는 640여 편을 모두 훑으므로, 몇 편 고칠 때는 이쪽을 쓴다.
 */
async function refreshArticlesFromFiles(
  client: Client,
  touched: [chapter: string, slug: string][]
): Promise<void> {
  for (const [chapter, slug] of touched) {
    const filePath = path.join(process.cwd(), "content", "articles", chapter, `${slug}.md`);
    if (!fs.existsSync(filePath)) continue;
    const { data, content } = matter(fs.readFileSync(filePath, "utf8"));
    const rawVis = String(data.visibility ?? "public").toLowerCase();
    const visValue = rawVis === "members-only" ? "members-only" : "public";
    const hiddenValue = rawVis === "draft" ? 1 : 0;
    await client.execute({
      sql: `UPDATE articles SET title = ?, subtitle = ?, excerpt = ?, body = ?,
              visibility = ?, hidden = ?,
              updated_at = CURRENT_TIMESTAMP
            WHERE chapter = ? AND slug = ?`,
      args: [
        String(data.title ?? slug),
        data.subtitle ? String(data.subtitle) : null,
        data.excerpt ? String(data.excerpt) : null,
        await renderMarkdown(content),
        visValue,
        hiddenValue,
        chapter,
        slug,
      ],
    });
    // 태그도 파일을 따른다 — 고친 글에서 뺀 태그가 검색에 남지 않도록.
    if (data.tags) {
      const tags = String(data.tags).split(",").map((t) => t.trim()).filter(Boolean);
      await client.execute({
        sql: `DELETE FROM article_tags
              WHERE article_id = (SELECT id FROM articles WHERE chapter = ? AND slug = ?)`,
        args: [chapter, slug],
      });
      for (const tag of tags) {
        await client.execute({
          sql: `INSERT OR IGNORE INTO article_tags (article_id, tag)
                SELECT id, ? FROM articles WHERE chapter = ? AND slug = ?`,
          args: [tag, chapter, slug],
        });
      }
    }
  }
}

/**
 * 파일을 원본으로 글 한 편을 통째로 맞춘다 — 없으면 넣고, 있으면 제목·본문·태그·공개 상태에
 * 더해 대표 이미지·날짜·필자까지 파일대로 덮어쓴다(refresh 는 이 셋을 건드리지 않는다).
 * from 이 있으면 그 장에 있던 같은 slug 행을 이 장으로 옮긴 뒤 맞춘다(이 장에 이미 행이 있으면
 * 옮기지 않고 옛 장의 행은 숨긴다).
 */
async function syncArticleFromFile(
  client: Client,
  chapter: string,
  slug: string,
  from?: string
): Promise<void> {
  const filePath = path.join(process.cwd(), "content", "articles", chapter, `${slug}.md`);
  if (!fs.existsSync(filePath)) return;
  // 배포 빌드의 60초 제한 안에 끝나도록 글 한 편을 왕복 한두 번(batch)으로 맞춘다.
  type Stmt = { sql: string; args: (string | number | null)[] };
  const stmts: Stmt[] = [];
  if (from && from !== chapter) {
    const here = await client.execute({
      sql: "SELECT 1 FROM articles WHERE chapter = ? AND slug = ?",
      args: [chapter, slug],
    });
    stmts.push(
      here.rows.length === 0
        ? {
            sql: `UPDATE articles SET chapter = ?, updated_at = CURRENT_TIMESTAMP WHERE chapter = ? AND slug = ?`,
            args: [chapter, from, slug],
          }
        : {
            sql: `UPDATE articles SET hidden = 1, updated_at = CURRENT_TIMESTAMP WHERE chapter = ? AND slug = ?`,
            args: [from, slug],
          }
    );
  }
  const { data, content } = matter(fs.readFileSync(filePath, "utf8"));
  const v = String(data.visibility ?? "public").toLowerCase();
  const visibility = v === "members-only" || v === "members" || v === "private" ? "members-only" : "public";
  const hidden = v === "draft" || v === "hidden" ? 1 : 0;
  const title = String(data.title ?? slug);
  const subtitle = data.subtitle ? String(data.subtitle) : null;
  const author = data.author ? String(data.author) : null;
  const excerpt = data.excerpt ? String(data.excerpt) : null;
  const cover = data.cover ? String(data.cover) : null;
  const date = toIsoDate(data.date);
  stmts.push(
    { sql: "DELETE FROM seeded_deletions WHERE chapter = ? AND slug = ?", args: [chapter, slug] },
    {
      sql: `INSERT OR IGNORE INTO articles
              (chapter, slug, title, subtitle, author, excerpt, cover, date, visibility, body)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '')`,
      args: [chapter, slug, title, subtitle, author, excerpt, cover, date, visibility],
    },
    {
      sql: `UPDATE articles SET title = ?, subtitle = ?, author = ?, excerpt = ?, cover = ?, date = ?,
              body = ?, visibility = ?, hidden = ?, updated_at = CURRENT_TIMESTAMP
            WHERE chapter = ? AND slug = ?`,
      args: [title, subtitle, author, excerpt, cover, date, await renderMarkdown(content), visibility, hidden, chapter, slug],
    }
  );
  if (data.tags) {
    stmts.push({
      sql: `DELETE FROM article_tags WHERE article_id = (SELECT id FROM articles WHERE chapter = ? AND slug = ?)`,
      args: [chapter, slug],
    });
    for (const tag of String(data.tags).split(",").map((t) => t.trim()).filter(Boolean)) {
      stmts.push({
        sql: `INSERT OR IGNORE INTO article_tags (article_id, tag) SELECT id, ? FROM articles WHERE chapter = ? AND slug = ?`,
        args: [tag, chapter, slug],
      });
    }
  }
  await client.batch(stmts, "write");
}

async function init(client: Client) {
  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS migrations_log (
      key TEXT PRIMARY KEY,
      run_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin','member')),
      joined_at TEXT,
      note TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS slides (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      image_path TEXT NOT NULL,
      kicker TEXT,
      title TEXT NOT NULL,
      excerpt TEXT,
      cta TEXT,
      href TEXT NOT NULL DEFAULT '/',
      position INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS videos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kicker TEXT,
      title TEXT NOT NULL,
      description TEXT,
      embed_url TEXT NOT NULL,
      provider TEXT,
      video_id TEXT,
      thumbnail_url TEXT,
      featured INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS articles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chapter TEXT NOT NULL,
      slug TEXT NOT NULL,
      title TEXT NOT NULL,
      subtitle TEXT,
      author TEXT,
      excerpt TEXT,
      cover TEXT,
      date TEXT NOT NULL,
      visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public','members-only')),
      body TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(chapter, slug)
    );

    CREATE TABLE IF NOT EXISTS article_tags (
      article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
      tag TEXT NOT NULL,
      PRIMARY KEY (article_id, tag)
    );
    CREATE INDEX IF NOT EXISTS idx_article_tags_tag ON article_tags(tag);

    CREATE TABLE IF NOT EXISTS page_backgrounds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      page TEXT UNIQUE NOT NULL,
      image_path TEXT,
      opacity REAL NOT NULL DEFAULT 0.2,
      position TEXT NOT NULL DEFAULT 'center',
      active INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS ebooks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT,
      pdf_url TEXT NOT NULL,
      cover_url TEXT,
      visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public','members-only')),
      position INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      author_id INTEGER,
      author_name TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0,
      views INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS post_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id INTEGER NOT NULL,
      file_url TEXT NOT NULL,
      file_name TEXT NOT NULL,
      file_size INTEGER NOT NULL DEFAULT 0,
      mime TEXT,
      position INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS seeded_deletions (
      chapter TEXT NOT NULL,
      slug    TEXT NOT NULL,
      PRIMARY KEY (chapter, slug)
    );

    -- 집무실에서 글을 저장할 때마다 바로 전 본문을 남긴다(편집기에서 되돌리기용)
    CREATE TABLE IF NOT EXISTS article_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      article_id INTEGER NOT NULL,
      body TEXT NOT NULL,
      saved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_article_revisions_article ON article_revisions(article_id, id);

    CREATE TABLE IF NOT EXISTS photo_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      description TEXT,
      cover_url TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS photos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category_id INTEGER REFERENCES photo_categories(id) ON DELETE SET NULL,
      title TEXT,
      description TEXT,
      image_url TEXT NOT NULL,
      taken_at TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public','members-only')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_photos_category ON photos(category_id);

    -- 회원 명단 — 회원수첩에서 공개 항목만 옮겨 둔다.
    -- 자택 주소·생년·전화번호는 저장하지 않는다 (lib/directory-parse.ts 에서 버림).
    CREATE TABLE IF NOT EXISTS directory_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      hanja TEXT,
      position TEXT,
      career TEXT,
      page_no INTEGER,
      sort_key TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS directory_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chapter_meta (
      chapter_slug TEXT PRIMARY KEY,
      cover_image TEXT,
      display_mode TEXT NOT NULL DEFAULT 'latest' CHECK(display_mode IN ('latest','featured','random')),
      featured_article_id INTEGER REFERENCES articles(id) ON DELETE SET NULL,
      visible INTEGER NOT NULL DEFAULT 1,
      position INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_directory_sort
      ON directory_members(sort_key);

    CREATE TABLE IF NOT EXISTS member_banners (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      subtitle TEXT,
      image_url TEXT NOT NULL,
      link_url TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_banners_active_position ON member_banners(active, position);

    CREATE TABLE IF NOT EXISTS submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      category TEXT NOT NULL DEFAULT 'other',
      message TEXT NOT NULL,
      file_url TEXT,
      file_name TEXT,
      status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','reviewing','done','archived')),
      ip_hash TEXT,
      user_agent TEXT,
      admin_note TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_submissions_status ON submissions(status);
    CREATE INDEX IF NOT EXISTS idx_submissions_created ON submissions(created_at DESC);

    CREATE TABLE IF NOT EXISTS page_visits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL,
      visitor_id TEXT,
      user_id INTEGER,
      referer TEXT,
      user_agent TEXT,
      visited_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_visits_path ON page_visits(path);
    CREATE INDEX IF NOT EXISTS idx_visits_visited_at ON page_visits(visited_at DESC);
    CREATE INDEX IF NOT EXISTS idx_visits_visitor ON page_visits(visitor_id);

    -- Blob → R2 일회성 마이그레이션 진행 상태 추적용 테이블.
    -- chunked 방식으로 여러 번 호출되어도 안전하게 이어 작업하기 위해 사용.
    CREATE TABLE IF NOT EXISTS migration_blob_to_r2 (
      blob_url TEXT PRIMARY KEY,
      r2_url TEXT NOT NULL,
      bytes INTEGER,
      copied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 이미 끝낸 작업 키를 한 번에 읽어 둔다.
  // 여기서 실패하면 그대로 오류를 낸다 — 빈 것으로 잘못 보면
  // 끝난 작업을 처음부터 다시 돌리게 되기 때문이다.
  await loadMigrationKeys(client);

  // ─── 마이그레이션: users 테이블에 추가 칼럼 (이미 있으면 skip) ──
  const userCols = await client.execute("PRAGMA table_info(users)");
  const colNames = userCols.rows.map((r) => String(r.name));
  const addCol = async (name: string, def: string) => {
    if (!colNames.includes(name)) {
      await client.execute(`ALTER TABLE users ADD COLUMN ${name} ${def}`);
    }
  };
  await addCol("email", "TEXT");
  await addCol("avatar_url", "TEXT");
  await addCol("auth_provider", "TEXT NOT NULL DEFAULT 'local'");
  await addCol("provider_id", "TEXT");
  // 가입 승인 상태 — 기존 계정은 모두 approved, 신규 자가가입만 pending
  await addCol("status", "TEXT NOT NULL DEFAULT 'approved'");

  // ─── 마이그레이션: posts 에 kind 컬럼 추가 ──
  // 소식은 두 게시판으로 나뉜다 — 공지사항(notice) / 자료실(material).
  // pinned 는 게시판 안에서 글을 위로 고정하는 별개 기능.
  // ─── 마이그레이션: photo_categories 에 hidden(숨김) 컬럼 추가 (2026-11-16) ──
  // 갤러리를 행사 중심으로 다시 짜면서, 옛 앨범은 지우지 않고 숨긴다(되돌릴 수 있게).
  const catCols = await client.execute("PRAGMA table_info(photo_categories)");
  if (!catCols.rows.some((r) => String(r.name) === "hidden")) {
    await client.execute(`ALTER TABLE photo_categories ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0`);
  }

  // ─── 마이그레이션: articles 에 hidden(비공개) 컬럼 추가 (2026-11-20) ──
  // 글 관리의 '비공개' 버튼용. visibility(공개/회원 전용)와 따로 둔다 —
  // 그 열에는 CHECK 제약이 있어 값을 늘리려면 운영 표를 다시 만들어야 하기 때문.
  // hidden=1 이면 사이트 어디에도(목록·검색·태그·사이트맵·주소 직접 입력) 나오지 않고,
  // 집무실에서만 보인다. 되돌리면 원래 공개/회원 전용 상태 그대로 돌아온다.
  const artCols = await client.execute("PRAGMA table_info(articles)");
  if (!artCols.rows.some((r) => String(r.name) === "hidden")) {
    await client.execute(`ALTER TABLE articles ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0`);
  }

  // ─── 마이그레이션: videos 에 event_date(행사 날짜) 컬럼 추가 (2026-11-16) ──
  // 영상은 올린 순서가 아니라 행사 순으로, 최근 행사가 위로 온다.
  const vidCols = await client.execute("PRAGMA table_info(videos)");
  if (!vidCols.rows.some((r) => String(r.name) === "event_date")) {
    await client.execute(`ALTER TABLE videos ADD COLUMN event_date TEXT`);
  }

  const postCols = await client.execute("PRAGMA table_info(posts)");
  const postColNames = postCols.rows.map((r) => String(r.name));
  if (!postColNames.includes("kind")) {
    await client.execute(
      `ALTER TABLE posts ADD COLUMN kind TEXT NOT NULL DEFAULT 'material'`
    );
  }

  // ─── 마이그레이션: posts 에 doc_date(자료 날짜) 컬럼 추가 ──
  // 자료실은 쓴 날이 아니라 제목이 가리키는 날짜 순으로 놓는다 (2026-11-16).
  if (!postColNames.includes("doc_date")) {
    await client.execute(`ALTER TABLE posts ADD COLUMN doc_date TEXT`);
  }

  // ─── 마이그레이션: chapter_meta 에 hero_image 컬럼 추가 ──
  const cmCols = await client.execute("PRAGMA table_info(chapter_meta)");
  const cmColNames = cmCols.rows.map((r) => String(r.name));
  if (!cmColNames.includes("hero_image")) {
    await client.execute(`ALTER TABLE chapter_meta ADD COLUMN hero_image TEXT`);
  }

  // ─── 마이그레이션: submissions 에 저작권·출처·동의 컬럼 추가 ──
  const subCols = await client.execute("PRAGMA table_info(submissions)");
  const subColNames = subCols.rows.map((r) => String(r.name));
  if (!subColNames.includes("consent_at")) {
    await client.execute(`ALTER TABLE submissions ADD COLUMN consent_at TEXT`);
  }
  if (!subColNames.includes("attribution_mode")) {
    await client.execute(`ALTER TABLE submissions ADD COLUMN attribution_mode TEXT DEFAULT 'name'`);
  }
  if (!subColNames.includes("others_consent")) {
    await client.execute(`ALTER TABLE submissions ADD COLUMN others_consent INTEGER DEFAULT 0`);
  }

  // ─── 마이그레이션: 사진 앨범을 연도 · 행사로 묶는다 ──
  // 갤러리는 맨 위를 연도로 나누고 그 아래에 행사별 앨범을 둔다.
  // year 는 묶는 기준, event_date 는 한 해 안에서 앨범을 늘어놓는 기준.
  const pcCols = await client.execute("PRAGMA table_info(photo_categories)");
  const pcColNames = pcCols.rows.map((r) => String(r.name));
  if (!pcColNames.includes("year")) {
    await client.execute(`ALTER TABLE photo_categories ADD COLUMN year INTEGER`);
  }
  if (!pcColNames.includes("event_date")) {
    await client.execute(`ALTER TABLE photo_categories ADD COLUMN event_date TEXT`);
  }
  await client.execute(
    `CREATE INDEX IF NOT EXISTS idx_photo_categories_year ON photo_categories(year)`
  );

  // email + provider_id 에 인덱스 (OAuth 로 빠르게 매칭)
  await client.execute(
    `CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)`
  );
  await client.execute(
    `CREATE INDEX IF NOT EXISTS idx_users_provider ON users(auth_provider, provider_id)`
  );

  // 성능 인덱스 — 자주 쓰이는 정렬/필터 조합
  await client.execute(
    `CREATE INDEX IF NOT EXISTS idx_articles_chapter_date ON articles(chapter, date DESC)`
  );
  await client.execute(
    `CREATE INDEX IF NOT EXISTS idx_articles_date ON articles(date DESC)`
  );
  await client.execute(
    `CREATE INDEX IF NOT EXISTS idx_slides_active_position ON slides(active, position)`
  );
  await client.execute(
    `CREATE INDEX IF NOT EXISTS idx_videos_featured ON videos(featured)`
  );
  await client.execute(
    `CREATE INDEX IF NOT EXISTS idx_photos_visibility_position ON photos(visibility, position)`
  );

  // 관리자 계정은 아래 ensureAdmin 이 보장한다. 데모 회원 샘플 시드는
  // 약한 기본 비밀번호(yeongga) 문제로 제거됨 — 실제 회원은 구글 로그인 또는
  // 관리자가 발급한 계정으로 가입한다.

  // ─── ensureAdmin: 매 부팅마다 admin 단일 계정 보장 + 중복 자동 병합 ──
  // 보장 사항
  //   1) ADMIN_USERNAME 으로 식별되는 canonical admin 한 명이 존재
  //   2) 그 사람의 email = ADMIN_EMAIL, role = 'admin'
  //   3) (env가 있으면) password_hash = hash(ADMIN_PASSWORD)
  //   4) 같은 ADMIN_EMAIL 로 다른 admin 행이 있으면 그쪽의 Google 연결 정보·
  //      avatar_url 을 canonical 로 흡수한 뒤 그 행을 삭제 (멱등).
  const adminUsername = process.env.ADMIN_USERNAME ?? "admin";
  const adminEmail = process.env.ADMIN_EMAIL ?? "cnkim74@gmail.com";
  const adminPassEnv = process.env.ADMIN_PASSWORD;

  // Step 1) canonical 찾기 또는 생성
  let canonicalId: number;
  const byUsername = await client.execute({
    sql: "SELECT id FROM users WHERE username = ? LIMIT 1",
    args: [adminUsername],
  });

  if (byUsername.rows.length > 0) {
    canonicalId = Number(byUsername.rows[0].id);
  } else {
    // username 매칭 실패 — 같은 이메일의 admin이 있으면 그걸 canonical 로 채택하고
    // username만 ADMIN_USERNAME 으로 리네임. 없으면 새로 생성.
    const byEmail = await client.execute({
      sql: "SELECT id FROM users WHERE email = ? AND role = 'admin' ORDER BY id LIMIT 1",
      args: [adminEmail],
    });
    if (byEmail.rows.length > 0) {
      canonicalId = Number(byEmail.rows[0].id);
      await client.execute({
        sql: "UPDATE users SET username = ? WHERE id = ?",
        args: [adminUsername, canonicalId],
      });
    } else {
      const ins = await client.execute({
        sql: `INSERT INTO users
              (username, name, email, password_hash, role, auth_provider, joined_at, note)
              VALUES (?, ?, ?, ?, 'admin', 'local', ?, ?)`,
        args: [
          adminUsername,
          "관리자",
          adminEmail,
          hashPassword(adminPassEnv ?? "yeongga"),
          new Date().toISOString().slice(0, 10),
          "초기 관리자 계정",
        ],
      });
      canonicalId = Number(ins.lastInsertRowid);
    }
  }

  // Step 2) 같은 email 로 매달려 있는 다른 admin 행 흡수 + 삭제
  const dups = await client.execute({
    sql: `SELECT id, auth_provider, provider_id, avatar_url
          FROM users
          WHERE email = ? AND role = 'admin' AND id != ?`,
    args: [adminEmail, canonicalId],
  });

  for (const dup of dups.rows) {
    const canon = (
      await client.execute({
        sql: "SELECT auth_provider, provider_id, avatar_url FROM users WHERE id = ?",
        args: [canonicalId],
      })
    ).rows[0];

    const sets: string[] = [];
    const args: (string | number | null)[] = [];

    if (canon.auth_provider === "local" && dup.auth_provider === "google") {
      sets.push("auth_provider = 'google'");
      sets.push("provider_id = ?");
      args.push(dup.provider_id == null ? null : String(dup.provider_id));
    }
    if (!canon.avatar_url && dup.avatar_url) {
      sets.push("avatar_url = ?");
      args.push(String(dup.avatar_url));
    }
    if (sets.length > 0) {
      args.push(canonicalId);
      await client.execute({
        sql: `UPDATE users SET ${sets.join(", ")} WHERE id = ?`,
        args,
      });
    }

    await client.execute({
      sql: "DELETE FROM users WHERE id = ?",
      args: [Number(dup.id)],
    });
    console.log(
      `[ensureAdmin] merged duplicate admin id=${dup.id} into canonical id=${canonicalId}`
    );
  }

  // Step 3) email/role/password 동기화
  if (adminPassEnv) {
    await client.execute({
      sql: `UPDATE users
            SET email = ?, password_hash = ?, role = 'admin'
            WHERE id = ?`,
      args: [adminEmail, hashPassword(adminPassEnv), canonicalId],
    });
  } else {
    await client.execute({
      sql: `UPDATE users SET email = ?, role = 'admin' WHERE id = ?`,
      args: [adminEmail, canonicalId],
    });
  }

  // 데모 회원 계정(kim/park/lee/jeong) 영구 삭제 — 약한 기본 비밀번호 'yeongga' 제거.
  // 초기 시드로 만들어진 로컬 인증 샘플 계정만 대상. (글의 author_name 은 남으므로 표시는 유지)
  if (!(await hasMigration(client, "remove-demo-members-v1"))) {
    await client.execute(
      `DELETE FROM users
         WHERE auth_provider = 'local' AND role = 'member'
           AND username IN ('kim','park','lee','jeong')`
    );
    await markMigration(client, "remove-demo-members-v1");
  }

  // 시드: 슬라이드
  const slideCount = (
    await client.execute("SELECT COUNT(*) as n FROM slides")
  ).rows[0].n as number;

  if (slideCount === 0) {
    const insert = (
      image: string,
      kicker: string,
      title: string,
      excerpt: string,
      cta: string,
      href: string,
      pos: number
    ) =>
      client.execute({
        sql: `INSERT INTO slides (image_path, kicker, title, excerpt, cta, href, position, active)
              VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
        args: [image, kicker, title, excerpt, cta, href, pos],
      });

    await insert(
      "/slides/cover-mountain.jpg",
      "卷頭言 · 권두언",
      "오래된 인연의\n새로운 기록",
      "스물여덟 해 동안 쌓아 온 영가회의 발자취를, 한 권의 매거진처럼 펼쳐 봅니다.",
      "회장의 인사 읽기",
      "/archive/yeongi/hoejang-insa",
      1
    );
    await insert(
      "/slides/cover-sea.jpg",
      "이번 호 · 모임",
      "양평에 모인\n가을의 하루",
      "단풍이 한창이던 두물머리에서 열한 명이 모였습니다. 그날의 회의록과 이야기를 옮겨 적습니다.",
      "회의록 보기",
      "/archive/moim/2025-chu-moim",
      2
    );
    await insert(
      "/slides/cover-lake.jpg",
      "사람 · 회원의 글",
      "멀리 있는\n너에게",
      "텃밭에서 거둔 가을 무, 그리고 부치지 못한 한 통의 편지. 회원들의 글을 한자리에 모았습니다.",
      "글 펼치기",
      "/archive/geul/oedongttal-pyeonji",
      3
    );
  }

  // 마이그레이션: 챕터명 정정 (한 번만 실행)
  if (!(await hasMigration(client, "chapter-rename-v1"))) {
    await client.execute("UPDATE articles SET chapter = 'jachwi' WHERE chapter = 'natnal'");
    await client.execute("UPDATE articles SET chapter = 'yeongi' WHERE chapter = 'yeon-gi'");
    await client.execute("UPDATE articles SET chapter = 'jachui' WHERE chapter = 'jachwi'");
    await markMigration(client, "chapter-rename-v1");
  }

  // 일회성 정리: 부실한 시리즈 글 26편 삭제 + 재시드 차단 (2대·4대 명사/축하/이사회)
  // 작업표 비고 [OCR 후 보완] 자리들로, 자료가 모이면 추후 정성껏 다시 작성
  if (!(await hasMigration(client, "purge-skeleton-moim-v1"))) {
    const skeletonSlugs = [
      // 2대 명사 5
      "2dae-1999-myeongsa-1", "2dae-2000-myeongsa-2", "2dae-2001-myeongsa-3",
      "2dae-2002-myeongsa-4", "2dae-2002-myeongsa-5",
      // 2대 축하 5
      "2dae-1999-chukha-1", "2dae-2000-chukha-2", "2dae-2001-chukha-3",
      "2dae-2002-chukha-4", "2dae-2002-chukha-5",
      // 2대 이사회 4
      "2dae-1999-isagae-1", "2dae-2000-isagae-2", "2dae-2001-isagae-3", "2dae-2002-isagae-4",
      // 4대 명사 5
      "4dae-2007-myeongsa-1", "4dae-2007-myeongsa-2", "4dae-2008-myeongsa-3",
      "4dae-2009-myeongsa-4", "4dae-2010-myeongsa-5",
      // 4대 축하 5
      "4dae-2007-chukha-1", "4dae-2008-chukha-2", "4dae-2008-chukha-3",
      "4dae-2009-chukha-4", "4dae-2010-chukha-5",
      // 4대 이사회 2
      "4dae-2008-isagae-1", "4dae-2010-isagae-2",
    ];
    for (const slug of skeletonSlugs) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: ["moim", slug],
      });
      // 재시드 차단 — 다음 콘텐츠 디렉토리 시드 시 다시 추가되지 않도록
      await client.execute({
        sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES (?, ?)",
        args: ["moim", slug],
      });
    }
    await markMigration(client, "purge-skeleton-moim-v1");
  }

  // 일회성 정리 v2: 매년 반복 평년 정기행사 60편 삭제 + 회장기별 묶음 5편으로 압축
  // 이전 v1과 마찬가지로 자료가 모이면 추후 정성껏 다시 작성
  if (!(await hasMigration(client, "purge-skeleton-moim-v2"))) {
    const skeletonSlugs = [
      // 1대 평년 정기총회 6편 (1985~1997)
      "1985-jeongi-sinnyeon", "1988-jeongi-sinnyeon", "1990-jeongi-sinnyeon",
      "1992-jeongi-sinnyeon", "1995-jeongi-sinnyeon", "1997-jeongi-sinnyeon",
      // 2대 평년 정기/신년/탐방 12편
      "2dae-1999-jeongi", "2dae-1999-sinnyeon", "2dae-1999-tambang",
      "2dae-2000-jeongi", "2dae-2000-sinnyeon", "2dae-2000-tambang",
      "2dae-2001-jeongi", "2dae-2001-sinnyeon", "2dae-2001-tambang",
      "2dae-2002-jeongi", "2dae-2002-sinnyeon", "2dae-2002-tambang",
      // 3대 평년 정기-신년/탐방/문화상 1~3회/묶음 시도 3편 = 14편
      "3dae-2003-jeongi-sinnyeon", "3dae-2003-tambang",
      "3dae-2004-jeongi-sinnyeon", "3dae-2004-tambang", "3dae-2004-munhwasang-1",
      "3dae-2005-jeongi-sinnyeon", "3dae-2005-tambang", "3dae-2005-munhwasang-2",
      "3dae-2006-jeongi-sinnyeon", "3dae-2006-tambang", "3dae-2006-munhwasang-3",
      "3dae-chukha-mum", "3dae-myeongsa-mum", "3dae-isagae-mum",
      // 4대 평년 신년-정기/탐방/문화상 4~7회/이사회 2006 = 13편
      "4dae-2006-isagae",
      "4dae-2007-sinnyeon-jeongi", "4dae-2007-tambang", "4dae-2007-munhwasang-4",
      "4dae-2008-sinnyeon-jeongi", "4dae-2008-tambang", "4dae-2008-munhwasang-5",
      "4dae-2009-sinnyeon-jeongi", "4dae-2009-tambang", "4dae-2009-munhwasang-6",
      "4dae-2010-sinnyeon-jeongi", "4dae-2010-tambang", "4dae-2010-munhwasang-7",
      // 5대 평년 정기/신년/탐방/이사회 2010 = 15편
      "5dae-2010-isagae",
      "5dae-2011-jeongi", "5dae-2011-sinnyeon", "5dae-2011-tambang-k",
      "5dae-2012-jeongi", "5dae-2012-sinnyeon", "5dae-2012-tambang-h", "5dae-2012-tambang-k",
      "5dae-2013-jeongi", "5dae-2013-sinnyeon", "5dae-2013-tambang-k",
      "5dae-2014-jeongi", "5dae-2014-sinnyeon", "5dae-2014-tambang-h", "5dae-2014-tambang-k",
    ];
    for (const slug of skeletonSlugs) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: ["moim", slug],
      });
      await client.execute({
        sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES (?, ?)",
        args: ["moim", slug],
      });
    }
    await markMigration(client, "purge-skeleton-moim-v2");
  }

  // 일회성: 샘플로 만들어진 글 5편 삭제 + 재시드 차단
  // 사용자가 사이트에서 삭제했으나, 콘텐츠 디렉토리에 남아 있어 시드 시 다시 복구되던 글들
  // (이번 작업에서 콘텐츠 파일도 함께 삭제됨)
  if (!(await hasMigration(client, "purge-sample-articles-v1"))) {
    const sampleSlugs: [string, string][] = [
      ["yeongi", "cheot-moim"],
      ["moim", "2025-chu-moim"],
      ["geul", "teotbat-ilji"],
      ["geul", "oedongttal-pyeonji"],
      ["saram", "kim-yeongseok"],
    ];
    for (const [chapter, slug] of sampleSlugs) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
      // 재시드 차단 — 다음 콘텐츠 시드 시 다시 추가되지 않도록
      await client.execute({
        sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES (?, ?)",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "purge-sample-articles-v1");
  }

  // 영가문화상 1회 시상식 옛 글 영구 삭제 — 40년사 분책에서 1회 수상자가
  // '하회별신굿탈놀이 보존회 (2003)' 가 아니라 '안동문화지킴이 (2006.1.9)' 로
  // 확인되어, 잘못된 정보의 옛 글을 삭제하고 새 슬러그 3dae-2006-munhwasang-1 로 작성.
  if (!(await hasMigration(client, "purge-wrong-munhwasang-1hoe-v1"))) {
    const slug = "yeongga-munhwasang-1hoe-sihaengshik";
    await client.execute({
      sql: "DELETE FROM articles WHERE slug = ?",
      args: [slug],
    });
    await client.execute({
      sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES (?, ?)",
      args: ["moim", slug],
    });
    await markMigration(client, "purge-wrong-munhwasang-1hoe-v1");
  }

  // 영가문화상 5대 8~11회 잘못된 글 영구 삭제 —
  // 40년사 분책 자료 정독 결과 영가문화상은 격년 시상으로:
  //   · 1회 2006.1.9 (안동문화지킴이)
  //   · 3회 2010.1.13 (안동문화원)
  //   · 4회 2012.1.9 (한국예총 안동시 지부)
  // 즉 5대 회장기(2011-2014)는 매년 시상 아니며 2012=4회·2014=5회가 정상.
  // 사이트의 5dae-201X-munhwasang-8~11 4편은 회차와 본문 모두 자료 없는
  // 부실 글로 확인되어 영구 삭제. 새 정확 글로 점진 대체 예정.
  if (!(await hasMigration(client, "purge-wrong-5dae-munhwasang-v1"))) {
    const slugs = [
      "5dae-2011-munhwasang-8",
      "5dae-2012-munhwasang-9",
      "5dae-2013-munhwasang-10",
      "5dae-2014-munhwasang-11",
    ];
    for (const slug of slugs) {
      await client.execute({
        sql: "DELETE FROM articles WHERE slug = ?",
        args: [slug],
      });
      await client.execute({
        sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES (?, ?)",
        args: ["moim", slug],
      });
    }
    await markMigration(client, "purge-wrong-5dae-munhwasang-v1");
  }

  // ── 창작·오독 글 20편 영구 비공개 (2026-09-09 전수 점검) ──────────────
  // 《영가회 40년사》 545쪽을 전부 OCR 해 색인을 만든 뒤, 40년사를 근거로
  // 든 글 202편의 사실(인명·직함·날짜·장소·숫자)을 원문과 1:1 대조한 결과.
  //
  // (가) 가공 인물·가공 직함 — 책 7쪽의 실제 역대회장은
  //     초대 김해길 · 2대 류목기 · 3대 금창태 · 4대 허동진 ·
  //     5대 류종묵 · 6대 김봉구 · 7대 김계동 이다.
  //     그런데 아래 글들은 2대 이상두 / 3대 류혁인 / 4대 김남식 으로 적고
  //     하지 않은 말을 인용부호로 실었다. '김남식' 은 책 전체에 없는 인물이고,
  //     '이상두' 는 실존하나 창립 발기인·회칙 초안자였을 뿐 회장이 아니다(27~33쪽).
  //
  // (나) 실명 회원 명의의 창작 수필 — 저자로 적힌 이양숙·최민식은 책 전체에
  //     등장하지 않는 사람이고, 박정희·류혁인·김해길 명의의 글도 책에 없다.
  //
  // (다) 근거 없는 행사 기록 — "1985년 봄, 버스 한 대, 마흔 명" 같은
  //     구체적 수치가 어떤 자료에도 없다.
  //
  // (라) 협찬 명단 오독 5편 — 책 62쪽 한 줄을 잘못 읽은 뒤 그 위에 경력까지
  //     지어냈다. 실제 원문은 오경의(전 마사회장, 국악인 9명) · 권영우(세명대
  //     총장) · 정동호(안동시장) · 강재우(대명웨딩홀) 이고, 136쪽의 하이닉스
  //     사장은 김종갑이다. 이름 교정만으로는 본문이 성립하지 않아 함께 내린다.
  //
  // 원본 .md 파일은 보존한다 — 자료가 확인되면 정확히 다시 쓰기 위함.
  if (!(await hasMigration(client, "purge-fabricated-2026-09-v1"))) {
    const fabricated: [string, string][] = [
      ["geul", "geul-andong-gil-leeyangsuk"],
      ["geul", "geul-yeongssi-sohwa-choiminsik"],
      ["geul", "geul-sonju-giong-parkjunghee"],
      ["geul", "geul-hoebi-ryuheok-in"],
      ["geul", "geul-cheot-chamsuk-kimhaegilh"],
      ["saram", "hoejang-yeonbo"],
      ["saram", "1dae-hoejang-choong"],
      ["saram", "wonro-chamsuk-gieok"],
      ["saram", "myungsa-oh-yeongnam"],
      ["saram", "myungsa-kwon-yeongjo"],
      ["saram", "myungsa-jeong-donghoon"],
      ["saram", "myungsa-kim-junggam"],
      ["saram", "myungsa-kang-jaewoo"],
      ["yeongi", "2dae-hoejang-sidae"],
      ["yeongi", "1990-balseo-moim"],
      ["yeongi", "2010-saedae-gyoryu"],
      ["yeongi", "chang-rip-20junyeon"],
      ["moim", "sinnyeon-haerye"],
      ["moim", "andong-tabang-1hoe"],
      ["moim", "chang-rip-40junyeon-haengsa"],
    ];
    for (const [chapter, slug] of fabricated) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
      // 재시드 차단 — 파일은 남기되 사이트에는 다시 오르지 않도록
      await client.execute({
        sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES (?, ?)",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "purge-fabricated-2026-09-v1");
  }

  // ── 원문 근거로 다시 쓴 글 반영 (2026-09-09) ─────────────────────────
  // purge-fabricated-2026-09-v1 로 내린 글 가운데 《영가회 40년사》에 실제
  // 근거가 있는 것들을 원문에서 다시 썼다. 재시드 차단을 풀고 옛 행을 지워
  // 파일에서 새로 시드되게 한다. 함께, 목차(325쪽)에서 확인된 기고자
  // 이름 오기(권형기→권원기, 김민연→김만연)를 담은 글들도 다시 시드한다.
  //   · 권형기는 책 전체에 없고 권원기가 목차·창립회원 명단(134쪽)에 있다.
  //   · 김만연은 339쪽 서명에 '전 내무부 계장, 부산시 3개국장 김 만 연'.
  // 母情의 세월(김경한)은 370~374쪽에 실재하는 글로 확인되어 자리표를
  // 원문으로 채웠다 — 앞서 375쪽으로 잘못 적혀 못 찾았던 것.
  if (!(await hasMigration(client, "reseed-corrected-2026-09-v1"))) {
    // (1) 다시 쓴 글 — 삭제 차단 해제
    const restored: [string, string][] = [
      ["saram", "hoejang-yeonbo"],
      ["saram", "wonro-chamsuk-gieok"],
      ["yeongi", "2dae-hoejang-sidae"],
      ["yeongi", "2010-saedae-gyoryu"],
      ["yeongi", "chang-rip-20junyeon"],
    ];
    for (const [chapter, slug] of restored) {
      await client.execute({
        sql: "DELETE FROM seeded_deletions WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }

    // (2) 본문이 바뀐 글 — 옛 행을 지워 파일에서 다시 시드되게 한다
    const refreshed: [string, string][] = [
      ...restored,
      ["geul", "geul-mojeong-sewol"],
      ["geul", "geul-geupbyeon-noblesse"],
      ["geul", "geul-don-daehayeo"],
      ["geul", "geul-saibi-noblesse"],
      ["geul", "geul-2008-haeoe-tambang"],
      ["geul", "geul-geumgangsan-heunjeok"],
      ["geul", "geul-hyangno-bonghyang"],
      ["moim", "4dae-2008-haeoe-tambang"],
      ["moim", "4dae-jeonggi-haengsa-mum"],
      ["saram", "4dae-heo-dongjin"],
      ["hyang", "yeongga-hyang-uimi"],
      ["jachui", "sajin-tambang-mum"],
      ["yeongi", "digital-archive-sijak"],
    ];
    for (const [chapter, slug] of refreshed) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }

    // (3) 전제가 허위라 파일째 지운 글 — 재시드 차단만 남긴다
    //     1990-balseo-moim: '3대 류혁인·4대 김남식의 1990년대'라 했으나
    //     1990년대는 초대 김해길 회장기(1977~1998)였다.
    //     chang-rip-40junyeon-haengsa: 40주년 '기념행사' 기록이 책에 없다.
    //     연혁 장의 chang-rip-40junyeon(40년사 편찬)으로 대체했다.
    for (const [chapter, slug] of [
      ["yeongi", "1990-balseo-moim"],
      ["moim", "chang-rip-40junyeon-haengsa"],
    ] as [string, string][]) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
      await client.execute({
        sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES (?, ?)",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "reseed-corrected-2026-09-v1");
  }

  // ── '결' 군더더기 정리 (2026-09-10) ──────────────────────────────────
  // 초기 생성 글의 문체가 '한 결의 …', '…다는 결.', '가장 단정한 결'처럼
  // 뜻 없는 '결'을 되풀이해 읽기 어려웠다. 뜻이 있는 결(결과·결정·해결·
  // 물결·한결같이…)은 먼저 가려 두고 건드리지 않는다.
  // 파일 내용으로 통째로 갈아끼우지 않고 DB 본문에 같은 규칙을 적용한다 —
  // 집무실에서 따로 고친 글을 덮어쓰지 않기 위함.
  // v2: 관형형 '…하는 결.' 규칙을 뒤늦게 넣어 키를 올렸다. 이미 정리된
  //     글에 다시 돌려도 바뀔 것이 없으므로 그대로 다시 실행해도 안전하다.
  if (!(await hasMigration(client, "tidy-gyeol-2026-09-v2"))) {
    const KEEP =
      /결과|결정|결국|결코|결의안|결의|결혼|결산|결말|결론|결합|결성|결속|결심|결재|결석|결손|결함|결딴|결박|결핵|결여|결근|결선|결점|결층|결제|결판|결투|결권|결백|결호|결항|결괘|결절|결집|결막|결단|결기|결승|결연|비결|연결|판결|해결|체결|타결|종결|단결|대결|한결|나뭇결|살결|물결|숨결|의결/g;

    const tidy = (input: string | null): string | null => {
      if (!input || !input.includes("결")) return input;
      let s = input;
      // 마스킹보다 먼저 — '결의(決意/決議)'는 뒤에 조사가 붙지 공백이 오지 않는다
      s = s.replace(/(?<![가-힣])한 결의[ \t]+(?=\S)/g, "");
      s = s.replace(/(?<![가-힣])한 결 한 결[ \t]*/g, "차근차근 ");

      const keep: string[] = [];
      s = s.replace(KEEP, (m) => "\u2E24K" + (keep.push(m) - 1) + "\u2E25");

      const R: [RegExp, string][] = [
        [/(?<=[가-힣])(다|까|네|자)(\*\*)?는 결(?=[.,:;)\s]|$)/gm, "$1$2"],
        [/(?<=[가-힣])이라는 결(?=[.,:;)\s]|$)/gm, "이다"],
        [/(?<=[가-힣])라는 결(?=[.,:;)\s]|$)/gm, "라는 것이다"],
        // 굵은 글씨 뒤에 빈칸이 낀 같은 꼴
        [/(?<=[가-힣])(다|까|네|자)(\*\*)?[ \t]+는 결(?=[.,:;)]|$)/gm, "$1$2"],
        // 관형형 '…하는 결.' 은 어미가 아니라 명사 자리다 → 모습
        [/(?<=[가-힣])는 결(?=[.,:;)]|$)/g, "는 모습"],
        [/한 호의 한 결로 이어/g, "한 호씩 이어"],
        [/(?<!의 )(?<![가-힣])한 결로[ \t]+(?=\S)/g, ""],
        [/단정한 결(?=[은는이가을를에로와과도만의]|[^가-힣]|$)/g, "단정한 모습"],
        [/단단한 결(?=[은는이가을를에로와과도만의]|[^가-힣]|$)/g, "단단한 대목"],
        [/정성스런 결(?=[은는이가을를에로와과도만의]|[^가-힣]|$)/g, "정성스런 모습"],
        [/자랑스런 결(?=[은는이가을를에로와과도만의]|[^가-힣]|$)/g, "자랑스런 일"],
        [/큰 결(?=[은는이가을를에로와과도만의]|[^가-힣]|$)/g, "큰 일"],
        [/깊은 결(?=[은는이가을를에로와과도만의]|[^가-힣]|$)/g, "깊은 대목"],
        [/새 결(?=[은는이가을를에로와과도만의]|[^가-힣]|$)/g, "새 소식"],
        [/(고운|따스한|귀한|또렷한|묵직한|고른|굵직한) 결(?=[은는이가을를에로와과도만의]|[^가-힣]|$)/g, "$1 모습"],
        [/(영가회|회|모임|자리|글)의 결(?=[을이은는에서])/g, "$1의 모습"],
        [/결을 받쳐 주/g, "뒷받침해 주"],
        [/한 호 한 호의 결로 이어/g, "한 호 한 호 이어"],
        [/한 호의 결로 이어/g, "호를 거듭하며 이어"],
        [/한 호의 결로 풀어/g, "호를 거듭하며 풀어"],
        [/(?<![가-힣])한 결 더/g, "한결 더"],
        [/단단해진 결(?=[은는이가을를에로와과도만의]|[^가-힣]|$)/g, "단단해진 대목"],
        [/다음 결에/g, "다음 걸음에"],
        [/(\d+)년의 결(?=[은는이가을를에로와과도만의]|[^가-힣]|$)/g, "$1년의 자취"],
        [/(두|세|네) 결이 한 자리에/g, "$1 가지가 한 자리에"],
        [/한 호의 한 결(?=[은는이가을를에로와과도만의]|[^가-힣]|$)/g, "한 호의 한 대목"],
        [/한 호의 두 결(?=[은는이가을를에로와과도만의]|[^가-힣]|$)/g, "한 호의 두 대목"],
        [/두 결의 글/g, "두 편의 글"],
        [/(단정한|단단한) 한 결(?=[은는이가을를에로와과도만의]|[^가-힣]|$)/g, "$1 대목"],
        [/(?<=[가-힣])의 결로/g, "의 모습으로"],
        [/(?<=[가-힣])의 결(?=[은는이가을를에과도만])/g, "의 모습"],
        [/(?<=[가-힣]) 결입니다/g, " 자리입니다"],
        [/(?<=[가-힣]) 결이다(?![가-힣])/g, " 모습이다"],
        // 바꾼 낱말에 맞춰 조사를 바로잡는다 (모습/대목/소식은 받침이 있다)
        [/(모습|대목|소식)로(?![가-힣])/g, "$1으로"],
        [/(모습|대목|소식)와(?![가-힣])/g, "$1과"],
      ];
      for (const [re, rep] of R) s = s.replace(re, rep);

      s = s.replace(/\u2E24K(\d+)\u2E25/g, (_m, i) => keep[Number(i)]);
      // 줄머리 들여쓰기는 건드리지 않는다 (마크다운 목록 보존)
      s = s.replace(/(?<=\S)[ \t]{2,}/g, " ");
      s = s.replace(/(?<=\S)[ \t]+([.,)])/g, "$1");
      return s;
    };

    const gyeolRows = await client.execute(
      "SELECT id, title, subtitle, excerpt, body FROM articles"
    );
    const gyeolUpdates: { sql: string; args: (string | number | null)[] }[] = [];
    for (const r of gyeolRows.rows) {
      const t = String(r.title ?? "");
      const sub = r.subtitle == null ? null : String(r.subtitle);
      const ex = r.excerpt == null ? null : String(r.excerpt);
      const bd = r.body == null ? null : String(r.body);
      const nt = tidy(t) ?? t;
      const ns = tidy(sub);
      const ne = tidy(ex);
      const nb = tidy(bd);
      if (nt !== t || ns !== sub || ne !== ex || nb !== bd) {
        gyeolUpdates.push({
          sql: "UPDATE articles SET title = ?, subtitle = ?, excerpt = ?, body = ? WHERE id = ?",
          args: [nt, ns, ne, nb, r.id as number],
        });
      }
    }
    // 한 번에 보내면 서버리스 시간제한에 걸리므로 50건씩 나눠 보낸다
    for (let i = 0; i < gyeolUpdates.length; i += 50) {
      await client.batch(gyeolUpdates.slice(i, i + 50));
    }
    await markMigration(client, "tidy-gyeol-2026-09-v2");
  }

  // ── 8대 회장 성함 교정: 윤상부 → 문상부 (2026-09-11) ─────────────────
  // 《영가회보》 8-1호 2면 인물사진 캡션이 '영가회장 문상부', 같은 면 기사가
  // '◇회장 문상부 … 문상부 회장 체제가 들어선 작년 6월부터'이다.
  // 8-3·8-5·8-9·8-13·9-1호와 40년사 어디에도 '윤상부'는 없다.
  // 초기 아카이빙 때 '문'을 '윤'으로 잘못 읽어 91편 242곳에 퍼졌다.
  if (!(await hasMigration(client, "fix-8dae-name-munsangbu-v1"))) {
    for (const col of ["title", "subtitle", "excerpt", "body"]) {
      await client.execute(
        `UPDATE articles SET ${col} = REPLACE(${col}, '윤상부', '문상부') WHERE ${col} LIKE '%윤상부%'`
      );
    }
    // 태그는 (article_id, tag) 기본키라 먼저 새 이름으로 넣고 옛 이름을 지운다
    await client.execute(
      "INSERT OR IGNORE INTO article_tags (article_id, tag) SELECT article_id, REPLACE(tag, '윤상부', '문상부') FROM article_tags WHERE tag LIKE '%윤상부%'"
    );
    await client.execute("DELETE FROM article_tags WHERE tag LIKE '%윤상부%'");
    await markMigration(client, "fix-8dae-name-munsangbu-v1");
  }

  // ── 영가회보 8-1호 원문 복원 + 지면 사진 (2026-09-11) ────────────────
  // 8-1호 12면 전 지면을 판독해 사이트 글 22편을 원문의 순서와 문장 그대로
  // 다시 썼다. 생성기가 끼워 넣은 소제목·〈편집실의 정리〉와 원문과 달라진
  // 문장을 걷어냈고, 직함·제목 오기(이동수=안동문화원장, 김광림=퇴계학연구원
  // 이사장, 김형동·권영세 메시지 제목 뒤바뀜, 이직상·박찬갑)를 바로잡았다.
  // 옛 행을 지워 파일에서 다시 시드되게 하고(seedKey 상향), 지면에서 꺼낸
  // 사진 25장을 갤러리 앨범 〈영가회보 8-1호〉로 등록한다.
  // 사진 파일은 public/archive-photos/hoebo/8-1/ 에 둔다.
  if (!(await hasMigration(client, "hoebo-8-1-restore-v1"))) {
    const restored81: [string, string][] = [
      ["moim", "hoebo-8-1-yeongga-himang-forum-1cha"],
      ["jachui", "hoebo-8-1-munhwasang-jisok"],
      ["geul", "hoebo-8-1-yunsangbu-column"],
      ["jachui", "hoebo-8-1-hoechik-imwon"],
      ["hyang", "hoebo-8-1-gohyangse"],
      ["hyang", "hoebo-8-1-jungangseon-bokseonhwa"],
      ["jachui", "hoebo-8-1-daepyo-gwangwangji"],
      ["jachui", "hoebo-8-1-hoebo-jachui"],
      ["saram", "hoebo-8-1-yeongga-saramdeul-1-gwon-taeyeon"],
      ["jachui", "hoebo-8-1-gihoek-daedam-poongsan-heungkuk"],
      ["geul", "hoebo-8-1-chumo-kum-changtae"],
      ["jachui", "hoebo-8-1-40nyeon-1-yeongga-sangrokhoe"],
      ["geul", "hoebo-8-1-kim-gwangrim-andong-naeil"],
      ["geul", "hoebo-8-1-yun-byeongjin-tonghap-gyeoldan"],
      ["geul", "hoebo-8-1-lee-dongsu-hyeoksin-boso"],
      ["geul", "hoebo-8-1-kim-hwidong-gwicheon-sang"],
      ["geul", "hoebo-8-1-kwon-yeongse-message"],
      ["geul", "hoebo-8-1-jaebalgan-chukha-5in"],
      ["geul", "hoebo-8-1-yeongga-madang-kim-daewon-sumuk"],
      ["saram", "hoebo-8-1-hanam-ryu-hansang"],
      ["geul", "hoebo-8-1-andong-mat-1-guksi"],
      ["jachui", "hoebo-8-1-singyu-hoewon-tukbyeol-hoebi"],
    ];
    for (const [chapter, slug] of restored81) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }

    await client.execute({
      sql: "INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position) VALUES (?, ?, ?, ?, ?)",
      args: ["영가회보 8-1호 (2022 겨울호)", "hoebo-8-1", "2022년 1월 15일 발행 《영가회보》 8-1호 지면에 실린 사진", "/archive-photos/hoebo/8-1/p01-1.webp", 100],
    });
    const cat81 = await client.execute({
      sql: "SELECT id FROM photo_categories WHERE slug = ?",
      args: ["hoebo-8-1"],
    });
    const cat81Id = Number(cat81.rows[0].id);
    const photos81: [string, string, string, number][] = [
      ["p01-1", "제1차 영가희망포럼 참석인사 기념촬영", "2021-11-30", 1],
      ["p01-2", "제1차 영가희망포럼에 참석한 주요인사들", "2021-11-30", 1],
      ["p02-1", "문상부 영가회장", "2022-01-15", 2],
      ["p03-1", "안동 월영교", "2022-01-15", 3],
      ["p03-5", "이용태 박약회 회장", "2022-01-15", 3],
      ["p03-4", "강보영 대구경북시도민회 회장", "2022-01-15", 3],
      ["p03-7", "권순한 소이상사 대표이사 회장", "2022-01-15", 3],
      ["p03-3", "류상번 영가회 감사", "2022-01-15", 3],
      ["p03-2", "권기진 (주)명진팜 대표이사", "2022-01-15", 3],
      ["p03-6", "남영찬 한국자원봉사포럼회장", "2022-01-15", 3],
      ["p04-1", "풍산", "2022-01-15", 4],
      ["p05-1", "류종묵 (주)흥국 회장", "2022-01-15", 5],
      ["p05-2", "(주)흥국 공장", "2022-01-15", 5],
      ["p06-1", "김광림 퇴계학연구원·국제퇴계학회이사장", "2022-01-15", 6],
      ["p06-2", "윤병진 안동 예천 통합추진위 수석간사", "2022-01-15", 6],
      ["p07-1", "이동수 안동문화원장", "2022-01-15", 7],
      ["p07-2", "김휘동 전 안동시장", "2022-01-15", 7],
      ["p08-2", "김형동 국회의원", "2022-01-15", 8],
      ["p08-1", "권영세 안동시장", "2022-01-15", 8],
      ["p08-4", "김호석 안동시의회 의장", "2022-01-15", 8],
      ["p08-3", "김영식 재경안동향우회 회장", "2022-01-15", 8],
      ["p10-2", "김대원 화백", "2022-01-15", 10],
      ["p10-1", "김대원 〈토계의 고가와 들녘〉, 화선지에 수묵, 1997년작", "2022-01-15", 10],
      ["p10-3", "하남 류한상 유고 서화 — 죽풍취성 창월반음", "2022-01-15", 10],
      ["p10-4", "하남 류한상 유고 글씨 — 원세개의 안중근 의사 추모시", "2022-01-15", 10],
    ];
    let pos81 = 0;
    for (const [file, title, takenAt, page] of photos81) {
      const url = `/archive-photos/hoebo/8-1/${file}.webp`;
      const has = await client.execute({
        sql: "SELECT 1 FROM photos WHERE image_url = ? LIMIT 1",
        args: [url],
      });
      if (has.rows.length === 0) {
        await client.execute({
          sql: "INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility) VALUES (?, ?, ?, ?, ?, ?, 'public')",
          args: [cat81Id, title, `《영가회보》 8-1호 (2022년 겨울호) ${page}면`, url, takenAt, pos81],
        });
      }
      pos81++;
    }
    await markMigration(client, "hoebo-8-1-restore-v1");
  }

  // ── 영가회보 8-2호 원문 복원 + 지면 사진 (2026-09-11) ────────────────
  // 8-2호 12면을 판독해 21편을 원문 그대로 다시 썼다. 필자·인명이 틀린 글이
  // 여럿이었다: 진평구→정동호, 김상영→강보영, 이종묵→이동필, 권용오→권원오,
  // 김명일→김영일, '운치림·윤서환'→윤좌형·윤세형(필자 정윤호), '평직'→퇴직(권영규).
  // 11면 '추모의 글 — 유천(柳泉) 김광원'은 원문에 없고 실제로는 이동익 서예 작품 소개였다.
  // 옛 행을 지워 파일에서 다시 시드되게 하고, 사진 36장을 앨범 〈영가회보 8-2호〉로 등록한다.
  if (!(await hasMigration(client, "hoebo-8-2-restore-v1"))) {
    const restored82: [string, string][] = [
      ["jachui", "hoebo-8-2-haengjeong-tonghap-josa"],
      ["hyang", "hoebo-8-2-wellness-50sun"],
      ["moim", "hoebo-8-2-sangsaeng-toron-6wol"],
      ["hyang", "hoebo-8-2-ktx-seoul-chulbal"],
      ["geul", "hoebo-8-2-jeong-jongsu-sangsaeng"],
      ["jachui", "hoebo-8-2-golfhoe-jaechulbal"],
      ["hyang", "hoebo-8-2-jibang-somyeol-teukbyeolbeop"],
      ["jachui", "hoebo-8-2-yoon-suk-yeol-andong-gongyak"],
      ["jachui", "hoebo-8-2-hoewon-dongjeong"],
      ["geul", "hoebo-8-2-jin-pyeonggu-gyeongbuk-doc-iijeon"],
      ["geul", "hoebo-8-2-kim-sangyoung-jibang-somyeol"],
      ["geul", "hoebo-8-2-kim-hwidong-gwicheon-ha"],
      ["geul", "hoebo-8-2-yeongga-galchae-gwigeoraesa"],
      ["geul", "hoebo-8-2-kwon-yongo-jeongsin-munhwa"],
      ["saram", "hoebo-8-2-yeongga-saramdeul-2-un-seo-hyeongje"],
      ["jachui", "hoebo-8-2-andong-yeongyeoseo-noraebi"],
      ["jachui", "hoebo-8-2-gihoek-daedam-seyoung-group"],
      ["geul", "hoebo-8-2-andong-mat-2-gangodeungeo"],
      ["geul", "hoebo-8-2-chumo-yucheon-kim-gwangwon"],
      ["geul", "hoebo-8-2-pyeongjik-haengbok-chatgi-1"],
      ["jachui", "hoebo-8-2-singyu-hoewon-sebeop-sangsik"],
    ];
    for (const [chapter, slug] of restored82) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }

    await client.execute({
      sql: "INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position) VALUES (?, ?, ?, ?, ?)",
      args: ["영가회보 8-2호 (2022 봄호)", "hoebo-8-2", "2022년 4월 15일 발행 《영가회보》 8-2호 지면에 실린 사진", "/archive-photos/hoebo/8-2/p01-1.webp", 101],
    });
    const cat82 = await client.execute({
      sql: "SELECT id FROM photo_categories WHERE slug = ?",
      args: ["hoebo-8-2"],
    });
    const cat82Id = Number(cat82.rows[0].id);
    const photos82: [string, string, string, number][] = [
      ["p01-1", "드론으로 촬영한 하회마을", "2022-04-15", 1],
      ["p02-1", "정종수 영가회 수석부회장", "2022-04-15", 2],
      ["p02-2", "영가골프회 첫 월례회", "2022-03-30", 2],
      ["p03-1", "박광주 기아자동차 상무이사", "2022-04-15", 3],
      ["p03-4", "권기진 안동고 총동창회 회장", "2022-04-15", 3],
      ["p03-3", "권순한 소이상사 대표이사 회장", "2022-04-15", 3],
      ["p03-7", "권택기 전 국회의원", "2022-04-15", 3],
      ["p03-8", "김한조 전 하나금융지주 부회장", "2022-04-15", 3],
      ["p03-2", "김형동 국회의원", "2022-04-15", 3],
      ["p03-5", "남영찬 법무법인 클라스 대표변호사", "2022-04-15", 3],
      ["p03-6", "박대섭 전 국방부 차관보", "2022-04-15", 3],
      ["p06-1", "김광홍 전 청원·청주 통합추진위원회 위원장", "2022-04-15", 6],
      ["p06-2", "이삼걸 강원랜드 대표이사", "2022-04-15", 6],
      ["p07-1", "정동호 안동시 초대·2대 민선시장", "2022-04-15", 7],
      ["p08-1", "강보영 대한민국시도민회연합 이사장", "2022-04-15", 8],
      ["p08-2", "김휘동 전 안동시장", "2022-04-15", 8],
      ["p09-1", "이동필 전 농림축산식품부 장관", "2022-04-15", 9],
      ["p09-2", "권원오 전 안동향우회장", "2022-04-15", 9],
      ["p10-2", "정윤호 전 안동MBC 보도국장", "2022-04-15", 10],
      ["p10-5", "구 안동역 앞 '안동역에서' 노래비", "2022-04-15", 10],
      ["p10-6", "안영모 세영그룹 회장", "2022-04-15", 10],
      ["p10-1", "세영그룹 사옥", "2022-04-15", 10],
      ["p11-1", "유천 이동익 서예 작품 — 퇴계 이황 시 '반타석'", "2022-04-15", 11],
      ["p11-2", "권영규 전 서울부시장", "2022-04-15", 11],
      ["p12-2", "신규회원 권인소", "2022-04-15", 12],
      ["p12-6", "신규회원 권호욱", "2022-04-15", 12],
      ["p12-10", "신규회원 김돈한", "2022-04-15", 12],
      ["p12-3", "신규회원 김성환", "2022-04-15", 12],
      ["p12-7", "신규회원 김태원", "2022-04-15", 12],
      ["p12-11", "신규회원 김한광", "2022-04-15", 12],
      ["p12-12", "신규회원 박규희", "2022-04-15", 12],
      ["p12-4", "신규회원 박기호", "2022-04-15", 12],
      ["p12-8", "신규회원 신승관", "2022-04-15", 12],
      ["p12-13", "신규회원 이동탁", "2022-04-15", 12],
      ["p12-5", "신규회원 이원욱", "2022-04-15", 12],
      ["p12-9", "신규회원 이형희", "2022-04-15", 12],
    ];
    let pos82 = 0;
    for (const [file, title, takenAt, page] of photos82) {
      const url = `/archive-photos/hoebo/8-2/${file}.webp`;
      const has = await client.execute({
        sql: "SELECT 1 FROM photos WHERE image_url = ? LIMIT 1",
        args: [url],
      });
      if (has.rows.length === 0) {
        await client.execute({
          sql: "INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility) VALUES (?, ?, ?, ?, ?, ?, 'public')",
          args: [cat82Id, title, `《영가회보》 8-2호 (2022년 봄호) ${page}면`, url, takenAt, pos82],
        });
      }
      pos82++;
    }
    await markMigration(client, "hoebo-8-2-restore-v1");
  }

  // 영가회보 8-3호(2022 여름호) 원문 복원: 25편 재시드 + 지면 사진 갤러리 앨범
  if (!(await hasMigration(client, "hoebo-8-3-restore-v1"))) {
    const restored83: [string, string][] = [
      ["jachui", "hoebo-8-3-tonghap-geupmulsal"],
      ["hyang", "hoebo-8-3-andongho-dalbit-yahaeng"],
      ["moim", "hoebo-8-3-kwon-gichang-anndong-chuim"],
      ["hyang", "hoebo-8-3-yecheon-gonchung-chukje"],
      ["geul", "hoebo-8-3-kim-myeongho-akiles-geon"],
      ["jachui", "hoebo-8-3-myeongye-hoewon"],
      ["moim", "hoebo-8-3-wonro-ochanhoe"],
      ["jachui", "hoebo-8-3-hoewon-dongjeong"],
      ["jachui", "hoebo-8-3-kim-jeonghyun-cheoltap-sanjang-suhun"],
      ["jachui", "hoebo-8-3-andong-ingu-gamso-yeojeon"],
      ["jachui", "hoebo-8-3-uijang-cheyukdaehoe"],
      ["hyang", "hoebo-8-3-gohyangse-siheungryeong"],
      ["jachui", "hoebo-8-3-yeongga-munhwasang-chuchun"],
      ["moim", "hoebo-8-3-dangsun-chukhayeon"],
      ["saram", "hoebo-8-3-yeongga-saramdeul-3-kim-heunghak"],
      ["geul", "hoebo-8-3-andong-mat-3-jjimdak"],
      ["geul", "hoebo-8-3-kim-huidong-jeongsin-munhwa-brand"],
      ["geul", "hoebo-8-3-jeong-changsik-45nyeon-samusil"],
      ["geul", "hoebo-8-3-kim-daryeong-ingu-gamso-jiwon"],
      ["geul", "hoebo-8-3-hwang-seonseok-myeondanwi-jutaek"],
      ["geul", "hoebo-8-3-andong-palgyeong"],
      ["geul", "hoebo-8-3-pyeongjik-haengbok-chatgi-2"],
      ["geul", "hoebo-8-3-kwon-giseong-gilsangji-sang"],
      ["geul", "hoebo-8-3-andong-sambe"],
      ["jachui", "hoebo-8-3-yeongga-sosik"],
    ];
    for (const [chapter, slug] of restored83) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }

    await client.execute({
      sql: "INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position) VALUES (?, ?, ?, ?, ?)",
      args: ["영가회보 8-3호 (2022 여름호)", "hoebo-8-3", "2022년 7월 15일 발행 《영가회보》 8-3호 지면에 실린 사진", "/archive-photos/hoebo/8-3/p01-1.webp", 102],
    });
    const cat83 = await client.execute({
      sql: "SELECT id FROM photo_categories WHERE slug = ?",
      args: ["hoebo-8-3"],
    });
    const cat83Id = Number(cat83.rows[0].id);
    const photos83: [string, string, string, number][] = [
      ["p01-1", "민선8기 권기창 안동시장 취임", "2022-07-01", 1],
      ["p01-2", "김학동 예천군수 취임", "2022-07-01", 1],
      ["p01-3", "월영교의 여름 (안동시 제공)", "2022-07-15", 1],
      ["p02-1", "김정호 경북대 교수", "2022-07-15", 2],
      ["p02-9", "명예회원 권기창 안동시장", "2022-07-15", 2],
      ["p02-10", "명예회원 이동필 전 농림축산식품부 장관", "2022-07-15", 2],
      ["p02-7", "명예회원 권기익 안동시의회 의장", "2022-07-15", 2],
      ["p02-8", "명예회원 권석환 안동문화원장", "2022-07-15", 2],
      ["p02-5", "명예회원 이동시 안동상공회의소 회장", "2022-07-15", 2],
      ["p02-6", "명예회원 권순협 안동농협조합장", "2022-07-15", 2],
      ["p02-3", "명예회원 남승섭 한국국학진흥 자문위원", "2022-07-15", 2],
      ["p02-4", "명예회원 정윤호 전 안동MBC 보도국장", "2022-07-15", 2],
      ["p02-2", "영가회 원로회원 오찬 간담회", "2022-06-29", 2],
      ["p03-1", "김세동 문화일보 논설위원", "2022-07-15", 3],
      ["p03-3", "김의승 서울특별시 제1행정부시장", "2022-07-15", 3],
      ["p03-8", "김휘동 수필집 「생명」", "2022-07-15", 3],
      ["p03-4", "박대섭 국군예비역불자연합회장", "2022-07-15", 3],
      ["p03-5", "손영호 한국장애인단체총연합회 상임대표", "2022-07-15", 3],
      ["p03-6", "송병일 경찰인재개발원장", "2022-07-15", 3],
      ["p03-7", "조은희 국회의원", "2022-07-15", 3],
      ["p03-2", "황현탁 「그곳엔 ?!이 있었다」", "2022-07-15", 3],
      ["p03-9", "철탑산업훈장을 수훈하는 김정현 대표", "2022-05-25", 3],
      ["p03-10", "제일 HR아웃소싱그룹 본사 제1,2사옥", "2022-07-15", 3],
      ["p04-1", "안동시의회 제9대 의원", "2022-07-01", 4],
      ["p04-2", "재경안동향우회 체육대회", "2022-06-04", 4],
      ["p05-2", "안동농협 에이플 사과", "2022-07-15", 5],
      ["p05-1", "권기창 안동시장 취임식에 참석한 주요인사들", "2022-07-01", 5],
      ["p06-1", "당선축하연 — 주요참석자들의 축하케이크 나눔식", "2022-06-24", 6],
      ["p06-4", "권기창 안동시장과 조은희 의원에 대한 축하 화환 전달", "2022-06-24", 6],
      ["p06-5", "당선축하연 — 권기창 안동시장", "2022-06-24", 6],
      ["p06-10", "당선축하연 — 조은희 국회의원", "2022-06-24", 6],
      ["p06-2", "당선축하연 — 취임축하 참석인사들", "2022-06-24", 6],
      ["p06-3", "당선축하연 — 화기애애한 저녁식사", "2022-06-24", 6],
      ["p06-11", "당선축하연 — 류목기 병산재단 이사장", "2022-06-24", 6],
      ["p06-6", "당선축하연 — 권기욱 우평건설 회장", "2022-06-24", 6],
      ["p06-8", "당선축하연 — 권인소 카이스트 교수", "2022-06-24", 6],
      ["p06-12", "당선축하연 — 김영식 재경안동향우회장", "2022-06-24", 6],
      ["p06-7", "당선축하연 — 김태원 NH투자증권 부사장", "2022-06-24", 6],
      ["p06-9", "당선축하연 — 권정달 전 국회의원", "2022-06-24", 6],
      ["p06-13", "당선축하연 — 강보영 대한민국시도민회연합 이사장", "2022-06-24", 6],
      ["p07-1", "정윤호 전 안동MBC 보도국장", "2022-07-15", 7],
      ["p07-3", "안동찜닭", "2022-07-15", 7],
      ["p07-2", "권기진 ㈜명진팜 대표이사 (출향 향토기업)", "2022-07-15", 7],
      ["p08-1", "김휘동 대구대 초빙교수·전 안동시장", "2022-07-15", 8],
      ["p08-2", "장원석 영가회 창립회원", "2022-07-15", 8],
      ["p09-2", "강보영 대한민국시도민회연합 이사장", "2022-07-15", 9],
      ["p09-1", "황현탁 전 주일한국대사관 공사", "2022-07-15", 9],
      ["p10-3", "남승섭 한국국학진흥 자문위원", "2022-07-15", 10],
      ["p10-2", "권영규 전 서울부시장", "2022-07-15", 10],
      ["p11-1", "권기성 세명대 석좌교수", "2022-07-15", 11],
      ["p11-3", "강주모 송파농협 상임감사", "2022-07-15", 11],
      ["p11-2", "베틀에서 베를 짜는 모습 (지면 옛 사진)", "2022-07-15", 11],
      ["p12-7", "신규회원 강경철", "2022-07-15", 12],
      ["p12-2", "신규회원 강신헌", "2022-07-15", 12],
      ["p12-3", "신규회원 강의국", "2022-07-15", 12],
      ["p12-4", "신규회원 남화영", "2022-07-15", 12],
      ["p12-5", "신규회원 손명철", "2022-07-15", 12],
      ["p12-6", "신규회원 정상태", "2022-07-15", 12],
    ];
    let pos83 = 0;
    for (const [file, title, takenAt, page] of photos83) {
      const url = `/archive-photos/hoebo/8-3/${file}.webp`;
      const has = await client.execute({
        sql: "SELECT 1 FROM photos WHERE image_url = ? LIMIT 1",
        args: [url],
      });
      if (has.rows.length === 0) {
        await client.execute({
          sql: "INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility) VALUES (?, ?, ?, ?, ?, ?, 'public')",
          args: [cat83Id, title, `《영가회보》 8-3호 (2022년 여름호) ${page}면`, url, takenAt, pos83],
        });
      }
      pos83++;
    }
    await markMigration(client, "hoebo-8-3-restore-v1");
  }

  // 영가회보 8-4호(2022 가을호) 원문 복원: 22편 재시드 + 지면 사진 갤러리 앨범
  if (!(await hasMigration(client, "hoebo-8-4-restore-v1"))) {
    const restored84: [string, string][] = [
      ["jachui", "hoebo-8-4-tonghap-bunri-gongyeon"],
      ["hyang", "hoebo-8-4-gaeul-chukje"],
      ["geul", "hoebo-8-4-nam-yeongchan-hyeoksin-dna"],
      ["moim", "hoebo-8-4-chulhyang-gidaep-gandamhoe"],
      ["jachui", "hoebo-8-4-munhwasang-chuchun-rogo-jeongyeong"],
      ["jachui", "hoebo-8-4-hoewon-dongjeong"],
      ["jachui", "hoebo-8-4-gihoek-daedam-dongbang"],
      ["hyang", "hoebo-8-4-gohyangse-10man-13man"],
      ["moim", "hoebo-8-4-ryu-jongmuk-haksaeng-gyeongnyeo"],
      ["moim", "hoebo-8-4-munhwa-yujeok-tambang"],
      ["jachui", "hoebo-8-4-3dae-munhwa-gwon-saeop"],
      ["moim", "hoebo-8-4-yeongga-himang-forum-2022"],
      ["saram", "hoebo-8-4-yeongga-saramdeul-4-kwon-yongcheol"],
      ["geul", "hoebo-8-4-kwon-giseong-gilsangji-ha"],
      ["geul", "hoebo-8-4-kwon-wono-haengbok-academy"],
      ["geul", "hoebo-8-4-byeongryeok-myeongmunga"],
      ["geul", "hoebo-8-4-andong-3da-3mu"],
      ["geul", "hoebo-8-4-pyeongjik-haengbok-chatgi-3"],
      ["moim", "hoebo-8-4-yecheongun-andong-yeoreum"],
      ["geul", "hoebo-8-4-andong-mat-4-muneo"],
      ["geul", "hoebo-8-4-chunpa-jang-wonseok-seoye"],
      ["jachui", "hoebo-8-4-yeongga-sosik"],
    ];
    for (const [chapter, slug] of restored84) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }

    await client.execute({
      sql: "INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position) VALUES (?, ?, ?, ?, ?)",
      args: ["영가회보 8-4호 (2022 가을호)", "hoebo-8-4", "2022년 10월 15일 발행 《영가회보》 8-4호 지면에 실린 사진", "/archive-photos/hoebo/8-4/p01-1.webp", 103],
    });
    const cat84 = await client.execute({
      sql: "SELECT id FROM photo_categories WHERE slug = ?",
      args: ["hoebo-8-4"],
    });
    const cat84Id = Number(cat84.rows[0].id);
    const photos84: [string, string, string, number][] = [
      ["p01-1", "2022 영가희망포럼", "2022-09-15", 1],
      ["p01-2", "안동국제탈춤페스티벌 차전놀이", "2022-10-02", 1],
      ["p02-1", "남영찬 법무법인 클라스 대표변호사", "2022-10-15", 2],
      ["p02-4", "출향기업체 대표들과 김형동 의원·권기창 시장 간담회", "2022-10-06", 2],
      ["p02-3", "출향기업체 대표 간담회", "2022-10-06", 2],
      ["p02-2", "영가회 공식로고", "2022-10-15", 2],
      ["p03-3", "금춘수 한화그룹 부회장", "2022-10-15", 3],
      ["p03-4", "김준현 경인약품 대표이사", "2022-10-15", 3],
      ["p03-5", "김대원 화백", "2022-10-15", 3],
      ["p03-6", "김형동 국회의원", "2022-10-15", 3],
      ["p03-8", "류상번 (사)박약회 서울지회장", "2022-10-15", 3],
      ["p03-7", "안영모 세영그룹 회장 명예경영학박사 학위수여", "2022-08-19", 3],
      ["p03-2", "이직상 영가회 부회장", "2022-10-15", 3],
      ["p03-9", "권기욱 우평건설 회장", "2022-10-15", 3],
      ["p03-10", "권기욱 우평건설 회장", "2022-10-15", 3],
      ["p04-1", "류종묵 전 영가회장과 안동고 출신 서울대 재학생들", "2022-08-26", 4],
      ["p04-2", "안동 동부권 3대문화권사업 드론사진", "2022-10-15", 4],
      ["p05-2", "영가희망포럼 — 경청하고 있는 참석자들", "2022-09-15", 5],
      ["p05-1", "영가희망포럼 — 토론회 참가자들의 국민의례", "2022-09-15", 5],
      ["p05-4", "영가희망포럼 — 주제발표 장면", "2022-09-15", 5],
      ["p05-3", "권기창 안동시장의 주제발표 PDF 한장면", "2022-09-15", 5],
      ["p06-1", "영가희망포럼 토론자 김선기 전 국가균형발전위원회 기획총괄국장", "2022-09-15", 6],
      ["p06-2", "영가희망포럼 토론자 유철균 대구경북연구원장", "2022-09-15", 6],
      ["p07-1", "영가희망포럼 토론자 이동원 한국정신문화재단 대표", "2022-09-15", 7],
      ["p07-2", "영가희망포럼 토론자 이재갑 안동시의회 의원", "2022-09-15", 7],
      ["p07-5", "인사말을 하고 있는 문상부 영가회 회장", "2022-09-15", 7],
      ["p07-3", "영가희망포럼 토론회 축하 화환", "2022-09-15", 7],
      ["p07-4", "진지하면서도 화기애애한 토론회장", "2022-09-15", 7],
      ["p07-6", "진지하면서도 화기애애한 토론회장", "2022-09-15", 7],
      ["p08-1", "정윤호 전 안동MBC 보도국장", "2022-10-15", 8],
      ["p08-2", "권기성 세명대 석좌교수", "2022-10-15", 8],
      ["p09-1", "권원오 대구경북시도민회 상근부회장", "2022-10-15", 9],
      ["p09-2", "병역명문가 인증 표창패", "2022-10-15", 9],
      ["p10-6", "남승섭 한국국학진흥원 자문위원", "2022-10-15", 10],
      ["p10-7", "안동시군 통합전의 안동군기", "2022-10-15", 10],
      ["p10-8", "권영규 전 서울부시장", "2022-10-15", 10],
      ["p11-3", "권세준 재경 예천군민회 용문면민회장", "2022-10-15", 11],
      ["p11-2", "삶아 놓은 안동 문어", "2022-10-15", 11],
      ["p11-1", "춘파 장원석 회원의 서예작품 '敬'", "2022-10-15", 11],
      ["p12-2", "신규회원 권기석", "2022-10-15", 12],
      ["p12-3", "신규회원 김성동", "2022-10-15", 12],
      ["p12-4", "신규회원 김승호", "2022-10-15", 12],
      ["p12-5", "신규회원 김완진", "2022-10-15", 12],
      ["p12-6", "신규회원 마숙룡", "2022-10-15", 12],
      ["p12-7", "신규회원 신종수", "2022-10-15", 12],
      ["p12-8", "신규회원 이유억", "2022-10-15", 12],
      ["p12-9", "신규회원 이조원", "2022-10-15", 12],
      ["p12-10", "신규회원 조은희", "2022-10-15", 12],
      ["p12-11", "신규회원 최민석", "2022-10-15", 12],
      ["p12-12", "신규회원 최진수", "2022-10-15", 12],
      ["p12-14", "김돈한 비씨엔씨 대표", "2022-10-15", 12],
      ["p12-16", "비씨엔씨 로고", "2022-10-15", 12],
      ["p12-15", "비씨엔씨 사옥", "2022-10-15", 12],
    ];
    let pos84 = 0;
    for (const [file, title, takenAt, page] of photos84) {
      const url = `/archive-photos/hoebo/8-4/${file}.webp`;
      const has = await client.execute({
        sql: "SELECT 1 FROM photos WHERE image_url = ? LIMIT 1",
        args: [url],
      });
      if (has.rows.length === 0) {
        await client.execute({
          sql: "INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility) VALUES (?, ?, ?, ?, ?, ?, 'public')",
          args: [cat84Id, title, `《영가회보》 8-4호 (2022년 가을호) ${page}면`, url, takenAt, pos84],
        });
      }
      pos84++;
    }
    await markMigration(client, "hoebo-8-4-restore-v1");
  }

  // 영가회보 8-5호(2023 겨울호) 원문 복원: 28편 재시드 + 지면 사진 갤러리 앨범
  if (!(await hasMigration(client, "hoebo-8-5-restore-v1"))) {
    const restored85: [string, string][] = [
      ["jachui", "hoebo-8-5-tonghap-hukkeun-dala-olla"],
      ["jachui", "hoebo-8-5-yeoseong-hoewon-chamyeo"],
      ["moim", "hoebo-8-5-jeonggi-chonghoe-sinnyeonhoe"],
      ["jachui", "hoebo-8-5-yeongga-gyeongje-forum-changlip"],
      ["jachui", "hoebo-8-5-jang-wonseok-chamyeo-yeongga-hwiho"],
      ["geul", "hoebo-8-5-yunsangbu-sinnyeonsa"],
      ["jachui", "hoebo-8-5-myeongye-hoewon-2-bun"],
      ["geul", "hoebo-8-5-kwon-yonggeun-tonghap-sangsaeng"],
      ["jachui", "hoebo-8-5-munhwasang-jeong-gwangyeong-chae-sunam"],
      ["jachui", "hoebo-8-5-hoewon-dongjeong"],
      ["geul", "hoebo-8-5-anhosam-seonbi-munhwa"],
      ["jachui", "hoebo-8-5-seongugu-hwakjeong"],
      ["jachui", "hoebo-8-5-andong-ingu-13man"],
      ["hyang", "hoebo-8-5-gohyangsarang-1wol-siheng"],
      ["jachui", "hoebo-8-5-unesco-3dae-categori"],
      ["jachui", "hoebo-8-5-yeongga-sosik-baepo-buhoejang"],
      ["moim", "hoebo-8-5-jaegyeong-hyangwoo-songnyeon"],
      ["saram", "hoebo-8-5-yeongga-saramdeul-5-jeong-hyeonseop"],
      ["jachui", "hoebo-8-5-andong-yecheon-gowi-gongmuwon"],
      ["hyang", "hoebo-8-5-sobi-gihan-man-nai"],
      ["geul", "hoebo-8-5-pyeongjik-haengbok-chatgi-4"],
      ["geul", "hoebo-8-5-yeongga-galchae-seonbi-jawonbongsa"],
      ["geul", "hoebo-8-5-kim-yujin-guinong"],
      ["geul", "hoebo-8-5-banchu-yeonghoru"],
      ["geul", "hoebo-8-5-andong-sat-uri-haenna-albap"],
      ["geul", "hoebo-8-5-andong-mat-5-jjimdak"],
      ["hyang", "hoebo-8-5-tokki-bongjesa"],
      ["jachui", "hoebo-8-5-yeongga-sosik"],
    ];
    for (const [chapter, slug] of restored85) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }

    await client.execute({
      sql: "INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position) VALUES (?, ?, ?, ?, ?)",
      args: ["영가회보 8-5호 (2023 겨울호)", "hoebo-8-5", "2023년 1월 15일 발행 《영가회보》 8-5호 지면에 실린 사진", "/archive-photos/hoebo/8-5/p01-4.webp", 104],
    });
    const cat85 = await client.execute({
      sql: "SELECT id FROM photo_categories WHERE slug = ?",
      args: ["hoebo-8-5"],
    });
    const cat85Id = Number(cat85.rows[0].id);
    const photos85: [string, string, string, number][] = [
      ["p01-4", "제1회 안동눈빛축제 (탈춤공원 일대)", "2022-12-16", 1],
      ["p01-5", "장원석 창립회원 신년휘호 '參與永嘉'", "2023-01-15", 1],
      ["p02-11", "영가회장 문상부", "2023-01-15", 2],
      ["p02-9", "명예회원 류철균 대구경북연구원장", "2023-01-15", 2],
      ["p02-10", "명예회원 이동원 한국정신문화재단 대표이사", "2023-01-15", 2],
      ["p02-8", "권중근 예천·안동 행정구역통합 신도시추진위원회 위원장", "2023-01-15", 2],
      ["p03-12", "영가문화상 정광영 시인", "2023-01-15", 3],
      ["p03-13", "영가선행상 채수남 씨", "2023-01-15", 3],
      ["p03-2", "권기욱 우평건설 회장", "2023-01-15", 3],
      ["p03-3", "권인소 카이스트 공과대학 교수", "2023-01-15", 3],
      ["p03-4", "권정달 전 한국자유총연맹 총재", "2023-01-15", 3],
      ["p03-10", "김경한 일송김동삼선생기념사업회 회장", "2023-01-15", 3],
      ["p03-5", "김한광 ㈜무썸 회장", "2023-01-15", 3],
      ["p03-6", "김형동 국회의원", "2023-01-15", 3],
      ["p03-8", "서정국 풍산그룹 부사장", "2023-01-15", 3],
      ["p03-7", "이용태 (사)박약회 회장", "2023-01-15", 3],
      ["p03-9", "최진수 농협본부 농촌지원부장", "2023-01-15", 3],
      ["p03-11", "「선비문화의 빛과 그림자」 표지 (김경동)", "2023-01-15", 3],
      ["p04-1", "신도시 추진위원회 행정구역통합 서명운동", "2023-01-15", 4],
      ["p04-2", "안동시 고향사랑기부제 홍보전단지", "2023-01-15", 4],
      ["p04-3", "재경대구경북시도민회 회장 이·취임식 (강보영·양재곤)", "2022-12-29", 4],
      ["p05-1", "재경안동향우회 송년의 밤", "2022-12-08", 5],
      ["p05-2", "영가회 로고", "2023-01-15", 5],
      ["p06-1", "새해 초대석 — 원로회의 류종묵 의장", "2022-12-21", 6],
      ["p06-2", "새해 초대석 — 류종묵 의장 인터뷰", "2022-12-21", 6],
      ["p07-1", "정윤호 전 안동MBC 보도국장", "2023-01-15", 7],
      ["p08-1", "김정호 경북대 교수", "2023-01-15", 8],
      ["p08-2", "권영규 전 서울부시장", "2023-01-15", 8],
      ["p09-2", "남영찬 법무법인 클라스 대표변호사", "2023-01-15", 9],
      ["p09-1", "김태진 공인회계사", "2023-01-15", 9],
      ["p10-3", "남승섭 한국국학진흥원 자문위원", "2023-01-15", 10],
      ["p10-4", "공민왕 친필 '映湖樓' 현판", "2023-01-15", 10],
      ["p11-2", "안동식혜", "2023-01-15", 11],
      ["p11-3", "작자미상 '토끼와호랑이'", "2023-01-15", 11],
      ["p12-1", "신규회원 권상희", "2023-01-15", 12],
      ["p12-5", "신규회원 권영식", "2023-01-15", 12],
      ["p12-8", "신규회원 김태곤", "2023-01-15", 12],
      ["p12-10", "신규회원 김학배", "2023-01-15", 12],
      ["p12-2", "신규회원 류경희", "2023-01-15", 12],
      ["p12-6", "신규회원 류광준", "2023-01-15", 12],
      ["p12-9", "신규회원 박병구", "2023-01-15", 12],
      ["p12-12", "신규회원 신난향", "2023-01-15", 12],
      ["p12-3", "신규회원 안종하", "2023-01-15", 12],
      ["p12-4", "신규회원 이인용", "2023-01-15", 12],
      ["p12-11", "신규회원 이정화", "2023-01-15", 12],
      ["p12-7", "신규회원 전중선", "2023-01-15", 12],
      ["p12-13", "금경수 대정산업(주) 대표", "2023-01-15", 12],
      ["p12-14", "대정산업(주) 포장 제품", "2023-01-15", 12],
      ["p12-15", "금경수 대정산업(주) 대표 (공장)", "2023-01-15", 12],
    ];
    let pos85 = 0;
    for (const [file, title, takenAt, page] of photos85) {
      const url = `/archive-photos/hoebo/8-5/${file}.webp`;
      const has = await client.execute({
        sql: "SELECT 1 FROM photos WHERE image_url = ? LIMIT 1",
        args: [url],
      });
      if (has.rows.length === 0) {
        await client.execute({
          sql: "INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility) VALUES (?, ?, ?, ?, ?, ?, 'public')",
          args: [cat85Id, title, `《영가회보》 8-5호 (2023년 겨울호) ${page}면`, url, takenAt, pos85],
        });
      }
      pos85++;
    }
    await markMigration(client, "hoebo-8-5-restore-v1");
  }

  // 영가회보 8-6호(2023 봄호) 원문 복원: 24편 재시드 + 지면 사진 갤러리 앨범
  if (!(await hasMigration(client, "hoebo-8-6-restore-v1"))) {
    const restored86: [string, string][] = [
      ["hyang", "hoebo-8-6-bio-saengmyeong-gukgasandan"],
      ["jachui", "hoebo-8-6-yeongga-gyeongje-yeonguwon"],
      ["jachui", "hoebo-8-6-yeongga-hoebo-huwonin"],
      ["jachui", "hoebo-8-6-yecheon-mingan-danche"],
      ["jachui", "hoebo-8-6-sigugu-jonsok-yogu"],
      ["jachui", "hoebo-8-6-nonghyup-johabjang"],
      ["jachui", "hoebo-8-6-hoewon-dongjeong"],
      ["geul", "hoebo-8-6-jeong-gwangyeong-interview"],
      ["geul", "hoebo-8-6-chae-sunam-interview"],
      ["hyang", "hoebo-8-6-gohyangsarang-1eok"],
      ["hyang", "hoebo-8-6-beophung-indo-gyo"],
      ["moim", "hoebo-8-6-jeonggi-chonghoe"],
      ["saram", "hoebo-8-6-ilsong-kim-dongsam"],
      ["geul", "hoebo-8-6-yoo-cheolgyun-metaverse"],
      ["geul", "hoebo-8-6-andong-seupsok-sejo-seongjong"],
      ["saram", "hoebo-8-6-yeongga-saramdeul-6-lee-jeongseok"],
      ["geul", "hoebo-8-6-jin-sejun-yuyeonhan-jihye"],
      ["geul", "hoebo-8-6-kwon-yongseol-teuksuseong"],
      ["geul", "hoebo-8-6-jae-ru-jeong-seonin"],
      ["geul", "hoebo-8-6-tae-sa-myo-anmyodang"],
      ["geul", "hoebo-8-6-andong-mat-6-hanwoo-sang"],
      ["geul", "hoebo-8-6-jeong-changsik-yurang-47nyeon"],
      ["geul", "hoebo-8-6-bom-yeokdong-baeksu-tetbat"],
      ["jachui", "hoebo-8-6-yeongga-sosik"],
    ];
    for (const [chapter, slug] of restored86) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }

    await client.execute({
      sql: "INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position) VALUES (?, ?, ?, ?, ?)",
      args: ["영가회보 8-6호 (2023 봄호)", "hoebo-8-6", "2023년 4월 15일 발행 《영가회보》 8-6호 지면에 실린 사진", "/archive-photos/hoebo/8-6/p05-1.webp", 105],
    });
    const cat86 = await client.execute({
      sql: "SELECT id FROM photo_categories WHERE slug = ?",
      args: ["hoebo-8-6"],
    });
    const cat86Id = Number(cat86.rows[0].id);
    const photos86: [string, string, string, number][] = [
      ["p01-1", "안동 월영교에 찾아온 봄 (안동시 제공)", "2023-04-15", 1],
      ["p02-1", "예천+안동 행정구역통합추진위원회 출범 — 권호량 위원장 인사말", "2023-03-17", 2],
      ["p02-2", "영가골프회 운영위원회", "2023-03-13", 2],
      ["p02-3", "조합장 권태형 (안동농협)", "2023-04-15", 2],
      ["p02-5", "조합장 배용규 (동안동농협)", "2023-04-15", 2],
      ["p02-8", "조합장 박영동 (서안동농협)", "2023-04-15", 2],
      ["p02-6", "조합장 권기봉 (남안동농협)", "2023-04-15", 2],
      ["p02-9", "조합장 강병도 (북안동농협)", "2023-04-15", 2],
      ["p02-7", "조합장 신정식 (안동와룡농협)", "2023-04-15", 2],
      ["p02-10", "조합장 전형숙 (안동봉화축협)", "2023-04-15", 2],
      ["p02-4", "조합장 이명우 (안동시산림조합)", "2023-04-15", 2],
      ["p02-11", "조합장 이달호 (예천농협)", "2023-04-15", 2],
      ["p02-12", "조합장 윤동훈 (남예천농협)", "2023-04-15", 2],
      ["p02-14", "조합장 이인진 (지보농협)", "2023-04-15", 2],
      ["p02-13", "조합장 김민식 (예천축협)", "2023-04-15", 2],
      ["p02-15", "조합장 조영환 (예천군산림조합)", "2023-04-15", 2],
      ["p03-5", "법무법인 클라스–한결 합병 양해각서 체결 (왼쪽 남영찬 변호사)", "2023-01-16", 3],
      ["p03-6", "이희범 부영그룹 회장", "2023-04-15", 3],
      ["p03-2", "조봉환 명지대 겸임교수", "2023-04-15", 3],
      ["p03-3", "전재원 가현텍스 대표세무사", "2023-04-15", 3],
      ["p03-9", "영가회 운영위원회", "2023-03-13", 3],
      ["p03-7", "영가문화상 시상 — 정광영", "2023-02-03", 3],
      ["p03-8", "영가선행상 수상자 채수남 씨", "2023-02-03", 3],
      ["p05-1", "2023 영가회 정기총회", "2023-02-03", 5],
      ["p05-2", "재신임을 받은 문상부 영가회장 인사", "2023-02-03", 5],
      ["p05-3", "정기총회 신년인사", "2023-02-03", 5],
      ["p05-4", "영가회 원로회원들", "2023-02-03", 5],
      ["p05-5", "영가 문화상 및 선행상 수상자 가족", "2023-02-03", 5],
      ["p05-6", "안동출신 트로트가수 이수나의 만찬장 공연", "2023-02-03", 5],
      ["p06-1", "김희곤 국립대한민국임시정부기념관장", "2023-04-15", 6],
      ["p06-3", "유철균 대구경북연구원장 정기총회 특강", "2023-02-03", 6],
      ["p07-1", "류을하 서애기념사업회 사무국장", "2023-04-15", 7],
      ["p07-2", "정윤호 전 안동MBC 보도국장", "2023-04-15", 7],
      ["p08-1", "권세준 한국정책방송 사장", "2023-04-15", 8],
      ["p09-1", "권호량 예천+안동 행정구역 통합추진위원장", "2023-04-15", 9],
      ["p09-5", "영호루", "2023-04-15", 9],
      ["p09-7", "소호헌", "2023-04-15", 9],
      ["p09-6", "수애당", "2023-04-15", 9],
      ["p09-8", "만휴정", "2023-04-15", 9],
      ["p09-9", "백운정", "2023-04-15", 9],
      ["p10-6", "남승섭 전 한국정신문화재단 사무처장", "2023-04-15", 10],
      ["p10-3", "太師廟 현판", "2023-04-15", 10],
      ["p10-4", "安廟堂 현판", "2023-04-15", 10],
      ["p10-5", "이유대 영가회 사무총장", "2023-04-15", 10],
      ["p10-7", "안동한우", "2023-04-15", 10],
      ["p11-1", "강의국 작품 — 한국현대미술작가연합회 장상 수상작", "2023-04-15", 11],
      ["p11-2", "신승문 전 농협지점장", "2023-04-15", 11],
      ["p12-3", "신규회원 강효상", "2023-04-15", 12],
      ["p12-4", "신규회원 김병욱", "2023-04-15", 12],
      ["p12-6", "신규회원 남태중", "2023-04-15", 12],
      ["p12-5", "신규회원 박기식", "2023-04-15", 12],
      ["p12-7", "신규회원 조병남", "2023-04-15", 12],
      ["p12-8", "문종호 영가회 사무국장", "2023-04-15", 12],
    ];
    let pos86 = 0;
    for (const [file, title, takenAt, page] of photos86) {
      const url = `/archive-photos/hoebo/8-6/${file}.webp`;
      const has = await client.execute({
        sql: "SELECT 1 FROM photos WHERE image_url = ? LIMIT 1",
        args: [url],
      });
      if (has.rows.length === 0) {
        await client.execute({
          sql: "INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility) VALUES (?, ?, ?, ?, ?, ?, 'public')",
          args: [cat86Id, title, `《영가회보》 8-6호 (2023년 봄호) ${page}면`, url, takenAt, pos86],
        });
      }
      pos86++;
    }
    await markMigration(client, "hoebo-8-6-restore-v1");
  }

  // 영가회보 8-7호(2023 여름호) 원문 복원: 21편 재시드 + 지면 사진 갤러리 앨범
  if (!(await hasMigration(client, "hoebo-8-7-restore-v1"))) {
    const restored87: [string, string][] = [
      ["jachui", "hoebo-8-7-gohyangsarang-yakjeong"],
      ["jachui", "hoebo-8-7-gunwi-daegu-pyeoni"],
      ["geul", "hoebo-8-7-sugu-chosim-gohyangsarang"],
      ["jachui", "hoebo-8-7-myeongye-hoewon-3-bun"],
      ["jachui", "hoebo-8-7-sangsaeng-hyeopjeong-hyeoprokyak"],
      ["hyang", "hoebo-8-7-gwinongguicun-jeonguk-10wi"],
      ["jachui", "hoebo-8-7-hoewon-dongjeong"],
      ["jachui", "hoebo-8-7-huh-dongjin-50nyeon"],
      ["jachui", "hoebo-8-7-andong-dongseoul-siwae-buseu"],
      ["saram", "hoebo-8-7-chumo-jo-yeongil-sijoshiin"],
      ["geul", "hoebo-8-7-kwon-yeongchal-tteok-sirui"],
      ["jachui", "hoebo-8-7-yeongga-gyeongje-seminar"],
      ["geul", "hoebo-8-7-im-jaegong-cha-han-jan"],
      ["geul", "hoebo-8-7-seok-geun-tteonan-jikineun"],
      ["geul", "hoebo-8-7-kim-huigu-yeoseong-gasanjeom"],
      ["geul", "hoebo-8-7-kwon-yeongcheol-renaissance"],
      ["geul", "hoebo-8-7-kwon-wono-bakyak-academy"],
      ["geul", "hoebo-8-7-kim-gyosik-ireobeorin-munhwa-yusan"],
      ["geul", "hoebo-8-7-jeong-jaeseok-jeongsin-munhwa"],
      ["geul", "hoebo-8-7-andong-mat-7-hanwoo-ha"],
      ["jachui", "hoebo-8-7-yeongga-sosik"],
    ];
    for (const [chapter, slug] of restored87) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }

    await client.execute({
      sql: "INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position) VALUES (?, ?, ?, ?, ?)",
      args: ["영가회보 8-7호 (2023 여름호)", "hoebo-8-7", "2023년 7월 15일 발행 《영가회보》 8-7호 지면에 실린 사진", "/archive-photos/hoebo/8-7/p06-1.webp", 106],
    });
    const cat87 = await client.execute({
      sql: "SELECT id FROM photo_categories WHERE slug = ?",
      args: ["hoebo-8-7"],
    });
    const cat87Id = Number(cat87.rows[0].id);
    const photos87: [string, string, string, number][] = [
      ["p01-1", "영가회 회원들과 권기창 안동시장의 고향사랑기부금 약정식", "2023-05-15", 1],
      ["p02-1", "권기창 안동시장", "2023-07-15", 2],
      ["p02-2", "명예회원 권영진 전 대구시장", "2023-07-15", 2],
      ["p02-4", "명예회원 정태주 국립안동대학교 총장", "2023-07-15", 2],
      ["p02-3", "명예회원 권태형 안동농협조합장", "2023-07-15", 2],
      ["p02-5", "안동시·예천군 도청신도시 상생 행정협의회 협약식", "2023-05-30", 2],
      ["p03-2", "권기익 안동시의회 의장", "2023-07-15", 3],
      ["p03-3", "권오을 전 국회의원", "2023-07-15", 3],
      ["p03-4", "권정달 안동성소병원 이사장", "2023-07-15", 3],
      ["p03-5", "금경수 대정산업(주) 대표이사", "2023-07-15", 3],
      ["p03-6", "김의승 서울시 행정1부시장", "2023-07-15", 3],
      ["p03-7", "김형동 국회의원", "2023-07-15", 3],
      ["p03-8", "남화영 소방청장", "2023-07-15", 3],
      ["p03-9", "문상부 영가회장·정종수 수석부회장 (칠곡 다부동 전적기념관)", "2023-06-20", 3],
      ["p03-10", "안영모 세영그룹 회장", "2023-07-15", 3],
      ["p03-11", "유철균 경북연구원장", "2023-07-15", 3],
      ["p03-12", "이원욱 세무법인 정담 대표세무사", "2023-07-15", 3],
      ["p03-13", "정태주 국립안동대학교 총장", "2023-07-15", 3],
      ["p03-14", "최명배 엑시콘 와이아이케이 그룹 회장 (한-홍콩 비즈니스라운드테이블)", "2023-07-15", 3],
      ["p04-1", "허동진 우당장학문화재단 이사장", "2023-07-15", 4],
      ["p04-2", "허동진 이사장 인터뷰", "2023-07-15", 4],
      ["p04-3", "허동진 인터뷰 지면 삽입 사진 — 감사패", "2023-07-15", 4],
      ["p04-4", "허동진 인터뷰 지면 삽입 사진 — 훈장", "2023-07-15", 4],
      ["p04-5", "시조시인 조영일", "2023-07-15", 4],
      ["p05-1", "정담 — 정종수 부회장, 권영진 전 대구시장, 문상부 회장", "2023-07-15", 5],
      ["p05-2", "지방분권에 대해 역설하는 권영진 전 대구시장", "2023-07-15", 5],
      ["p06-1", "영가경제연구원 창립 기념 세미나 참석 주요인사들", "2023-05-15", 6],
      ["p06-2", "문상부 영가회장 인사말", "2023-05-15", 6],
      ["p06-3", "남영찬 영가경제연구원 이사장", "2023-05-15", 6],
      ["p07-1", "주제발표 — 최종익 안동시 경제산업국장", "2023-05-15", 7],
      ["p07-2", "주제발표 — 이재갑 안동시의원", "2023-05-15", 7],
      ["p07-3", "영가경제연구원 창립 기념 세미나 종합토론회", "2023-05-15", 7],
      ["p08-2", "양재곤 재경대구경북시도민회장", "2023-07-15", 8],
      ["p08-1", "석근 제35대 재경예천군민회장", "2023-07-15", 8],
      ["p09-2", "김봉구 고려대 명예교수·영가회 제6대회장", "2023-07-15", 9],
      ["p09-1", "권태형 안동농협 조합장", "2023-07-15", 9],
      ["p10-2", "권원오 박약회 상임부회장", "2023-07-15", 10],
      ["p10-1", "김균식 경인매일신문 회장", "2023-07-15", 10],
      ["p11-2", "금경수 재경안동향우회장", "2023-07-15", 11],
      ["p11-3", "이유대 영가회 사무총장", "2023-07-15", 11],
      ["p11-4", "육회", "2023-07-15", 11],
      ["p11-5", "갈비찜", "2023-07-15", 11],
      ["p12-3", "신규회원 김균식", "2023-07-15", 12],
      ["p12-4", "신규회원 김성한", "2023-07-15", 12],
      ["p12-8", "신규회원 박수용", "2023-07-15", 12],
      ["p12-5", "신규회원 이종섭", "2023-07-15", 12],
      ["p12-6", "문종호 영가회 사무국장", "2023-07-15", 12],
    ];
    let pos87 = 0;
    for (const [file, title, takenAt, page] of photos87) {
      const url = `/archive-photos/hoebo/8-7/${file}.webp`;
      const has = await client.execute({
        sql: "SELECT 1 FROM photos WHERE image_url = ? LIMIT 1",
        args: [url],
      });
      if (has.rows.length === 0) {
        await client.execute({
          sql: "INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility) VALUES (?, ?, ?, ?, ?, ?, 'public')",
          args: [cat87Id, title, `《영가회보》 8-7호 (2023년 여름호) ${page}면`, url, takenAt, pos87],
        });
      }
      pos87++;
    }
    await markMigration(client, "hoebo-8-7-restore-v1");
  }

  // 영가회보 8-8호(2023 가을호) 원문 복원: 24편 재시드 + 지면에 없는 창작 인터뷰 1편 비공개 + 지면 사진 갤러리 앨범
  if (!(await hasMigration(client, "hoebo-8-8-restore-v1"))) {
    const restored88: [string, string][] = [
      ["jachui", "hoebo-8-8-seongugu-jonsok"],
      ["jachui", "hoebo-8-8-yeongga-gyeongje-yeonguwon-mamuri"],
      ["hyang", "hoebo-8-8-andong-nal-haengsa"],
      ["geul", "hoebo-8-8-jeong-jongsu-jibang-balgyeon"],
      ["jachui", "hoebo-8-8-myeongyero-andong-in-sang"],
      ["jachui", "hoebo-8-8-seoul-andong-5-bunya"],
      ["jachui", "hoebo-8-8-hoewon-dongjeong"],
      ["jachui", "hoebo-8-8-ryu-mokki-pungsan-interview"],
      ["moim", "hoebo-8-8-tuja-yuchi-jamun-uiwonhoe"],
      ["moim", "hoebo-8-8-yeokdae-hoejang-wonro-gandam"],
      ["hyang", "hoebo-8-8-gohyangsarang-3eok"],
      ["jachui", "hoebo-8-8-chungnyeo-siljongja"],
      ["geul", "hoebo-8-8-lee-jaeil-yejeongdoen-mirae"],
      ["jachui", "hoebo-8-8-andong-dae-gukripuidae"],
      ["hyang", "hoebo-8-8-okdong-parkgolf"],
      ["geul", "hoebo-8-8-kim-jisook-doonong"],
      ["geul", "hoebo-8-8-park-geunsik-anbo-taese"],
      ["geul", "hoebo-8-8-kwon-sejun-yecheon-doyak"],
      ["geul", "hoebo-8-8-andong-chunchu-gukmang-sanha"],
      ["geul", "hoebo-8-8-kim-changjun-oppenheimer"],
      ["geul", "hoebo-8-8-cheongbaek-li-bobaek-dang"],
      ["geul", "hoebo-8-8-do-jaeeok-baekdugancang-nakdong"],
      ["geul", "hoebo-8-8-andong-mat-9-honjip-jangi"],
      ["jachui", "hoebo-8-8-yeongga-sosik"],
    ];
    for (const [chapter, slug] of restored88) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }
    // 3면에 실린 적 없는 '김영식·권영식 스페셜 인터뷰' — purge-fabricated 와 같은 방식으로 내림(파일 보존)
    const fabricated88: [string, string][] = [
      ["geul", "hoebo-8-8-kim-yeongsik-kwon-yeongsik-interview"],
    ];
    for (const [chapter, slug] of fabricated88) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
      await client.execute({
        sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES (?, ?)",
        args: [chapter, slug],
      });
    }

    await client.execute({
      sql: "INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position) VALUES (?, ?, ?, ?, ?)",
      args: ["영가회보 8-8호 (2023 가을호)", "hoebo-8-8", "2023년 10월 15일 발행 《영가회보》 8-8호 지면에 실린 사진", "/archive-photos/hoebo/8-8/p05-1.webp", 107],
    });
    const cat88 = await client.execute({
      sql: "SELECT id FROM photo_categories WHERE slug = ?",
      args: ["hoebo-8-8"],
    });
    const cat88Id = Number(cat88.rows[0].id);
    const photos88: [string, string, string, number][] = [
      ["p01-1", "경북도청신도시 9개 주민단체의 안동·예천 선거구 존속 촉구 기자회견", "2023-09-27", 1],
      ["p01-2", "안동시 승격 60주년 기념 '안동의 날' 행사", "2023-10-03", 1],
      ["p02-1", "정종수 영가회 수석부회장", "2023-10-15", 2],
      ["p02-2", "서울특별시-안동시 교류강화 업무협약", "2023-10-06", 2],
      ["p02-3", "명예로운 안동인상 김영식 전 재경안동향우회장", "2023-10-15", 2],
      ["p02-4", "명예로운 안동인상 권영식 넷마블(주) 대표이사", "2023-10-15", 2],
      ["p02-5", "자랑스런 안동시민상 김숙자 전 (주)회곡양조장 대표", "2023-10-15", 2],
      ["p02-6", "명예로운 안동인상 이재하 삼보모터스(주) 대표이사", "2023-10-15", 2],
      ["p02-7", "특별상 박성수 전 안동시 부시장", "2023-10-15", 2],
      ["p03-2", "김성한 DGB생명보험 대표이사", "2023-10-15", 3],
      ["p03-3", "김형동 국회의원", "2023-10-15", 3],
      ["p03-4", "남영찬 법무법인 클라스 대표(영가경제연구원 이사장)", "2023-10-15", 3],
      ["p03-5", "류종묵 영가회 원로대표회의 의장", "2023-10-15", 3],
      ["p03-6", "류진 한국경제인협회 회장(풍산그룹 회장)", "2023-10-15", 3],
      ["p03-7", "조봉환 영가경제연구원 원장", "2023-10-15", 3],
      ["p04-2", "류목기 제2대 영가회장(풍산그룹 상임고문)", "2023-09-14", 4],
      ["p04-7", "류목기 제2대 영가회장 인터뷰", "2023-09-14", 4],
      ["p04-5", "류목기 제2대 영가회장", "2023-09-14", 4],
      ["p04-6", "류목기 자서전 「무서잡록」(無序雜錄)", "2023-10-15", 4],
      ["p05-2", "안동시 투자유치자문위원회 출범식", "2023-10-03", 5],
      ["p05-1", "영가회 원로회원·임원 간담회 (역대 회장 참석)", "2023-09-14", 5],
      ["p06-2", "이재욱 전 농림축산식품부 차관", "2023-10-15", 6],
      ["p06-3", "안동시민 국립의과대학 유치 궐기대회", "2023-10-15", 6],
      ["p07-1", "김의승 서울특별시 행정1부시장", "2023-10-15", 7],
      ["p07-2", "박대섭 전 국방부 인사복지실장", "2023-10-15", 7],
      ["p08-1", "권세준 한국정책방송 사장", "2023-10-15", 8],
      ["p08-2", "정윤호 前 안동MBC 보도국장", "2023-10-15", 8],
      ["p09-2", "김원 서울시립대 부총장 역임·안동시장학재단 공동이사장", "2023-10-15", 9],
      ["p10-6", "남승섭 前 한국정신문화재단 사무처장", "2023-10-15", 10],
      ["p10-3", "'寶白堂' 현판", "2023-10-15", 10],
      ["p10-5", "만휴정 현판 '吾家無寶物 寶物惟淸白'", "2023-10-15", 10],
      ["p10-4", "만휴정 현판 '持身謹愼 待人忠厚'", "2023-10-15", 10],
      ["p10-7", "2023 안동국제탈춤페스티벌", "2023-10-15", 10],
      ["p11-3", "권오춘 퇴계학진흥회 부회장", "2023-10-15", 11],
      ["p11-2", "이유대 영가회 사무총장", "2023-10-15", 11],
      ["p11-4", "북안동농협 '안동마' 광고홍보물", "2023-10-15", 11],
      ["p11-5", "북안동농협 마제품 '잊지마' 광고홍보물", "2023-10-15", 11],
      ["p12-3", "문종호 영가회 사무국장", "2023-10-15", 12],
    ];
    let pos88 = 0;
    for (const [file, title, takenAt, page] of photos88) {
      const url = `/archive-photos/hoebo/8-8/${file}.webp`;
      const has = await client.execute({
        sql: "SELECT 1 FROM photos WHERE image_url = ? LIMIT 1",
        args: [url],
      });
      if (has.rows.length === 0) {
        await client.execute({
          sql: "INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility) VALUES (?, ?, ?, ?, ?, ?, 'public')",
          args: [cat88Id, title, `《영가회보》 8-8호 (2023년 가을호) ${page}면`, url, takenAt, pos88],
        });
      }
      pos88++;
    }
    await markMigration(client, "hoebo-8-8-restore-v1");
  }

  // 영가회보 8-9호(2024 겨울호) 원문 복원: 25편 재시드 + 지면 사진 갤러리 앨범
  if (!(await hasMigration(client, "hoebo-8-9-restore-v1"))) {
    const restored89: [string, string][] = [
      ["jachui", "hoebo-8-9-410-chongseon"],
      ["jachui", "hoebo-8-9-yeogeowido-hwiho"],
      ["moim", "hoebo-8-9-jeonggi-chonghoe"],
      ["geul", "hoebo-8-9-yunsangbu-sinnyeonsa"],
      ["jachui", "hoebo-8-9-nuga-twina"],
      ["jachui", "hoebo-8-9-andong-yeokjeom-saeop"],
      ["jachui", "hoebo-8-9-hoewon-dongjeong"],
      ["hyang", "hoebo-8-9-gohyangsarang-donnae-2wi"],
      ["jachui", "hoebo-8-9-gyeongbuk-baljeon-hyeobuihoe"],
      ["hyang", "hoebo-8-9-ktx-seoul-yeokjang"],
      ["jachui", "hoebo-8-9-andong-ingu-15man"],
      ["geul", "hoebo-8-9-lee-jaebeom-gieop-saraya"],
      ["moim", "hoebo-8-9-jeonggi-chonghoe-imomo"],
      ["geul", "hoebo-8-9-park-jaebeom-jeongsin-munhwa"],
      ["jachui", "hoebo-8-9-noinaingu-26peo"],
      ["moim", "hoebo-8-9-jaegyeong-hyangwoo-1000"],
      ["jachui", "hoebo-8-9-jang-wonseok-changlip-juyeok"],
      ["geul", "hoebo-8-9-kim-gukju-jiyeok-daehak"],
      ["geul", "hoebo-8-9-kim-huidong-20segi-hyeoksin"],
      ["geul", "hoebo-8-9-kim-gwangsik-gugu-saemyeong"],
      ["geul", "hoebo-8-9-toigye-yeoseongdeul"],
      ["geul", "hoebo-8-9-kim-daewon-jeongja"],
      ["geul", "hoebo-8-9-andong-chunchu-3-1"],
      ["geul", "hoebo-8-9-ryu-yeongcheol-sigan-namyeon"],
      ["jachui", "hoebo-8-9-yeongga-sosik"],
    ];
    for (const [chapter, slug] of restored89) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }

    await client.execute({
      sql: "INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position) VALUES (?, ?, ?, ?, ?)",
      args: ["영가회보 8-9호 (2024 겨울호)", "hoebo-8-9", "2024년 1월 22일 발행 《영가회보》 8-9호 지면에 실린 사진", "/archive-photos/hoebo/8-9/p01-5.webp", 108],
    });
    const cat89 = await client.execute({
      sql: "SELECT id FROM photo_categories WHERE slug = ?",
      args: ["hoebo-8-9"],
    });
    const cat89Id = Number(cat89.rows[0].id);
    const photos89: [string, string, string, number][] = [
      ["p01-4", "이동익 원로회원 신년휘호 '與古爲徒'", "2024-01-22", 1],
      ["p01-5", "영가회 2024년 정기총회", "2024-01-19", 1],
      ["p02-10", "문상부 영가회 회장", "2024-01-22", 2],
      ["p02-11", "제22대 총선 안동·예천 — 김형동 국민의힘 국회의원", "2024-01-22", 2],
      ["p02-14", "제22대 총선 안동·예천 — 김명호 전 경북도의원", "2024-01-22", 2],
      ["p02-13", "제22대 총선 안동·예천 — 안형진 변호사", "2024-01-22", 2],
      ["p02-12", "제22대 총선 안동·예천 — 김의승 전 서울시 행정1부시장", "2024-01-22", 2],
      ["p02-15", "제22대 총선 안동·예천 — 권용수 건국대 교수", "2024-01-22", 2],
      ["p03-3", "김성철 넷마블 문화재단 대표", "2024-01-22", 3],
      ["p03-5", "김영일 영가회 감사", "2024-01-22", 3],
      ["p03-4", "남영찬 영가경제연구원 이사장", "2024-01-22", 3],
      ["p03-9", "류종묵 영가회 원로대표회의 의장", "2024-01-22", 3],
      ["p03-8", "최명배 엑시콘그룹 회장", "2024-01-22", 3],
      ["p03-6", "최진석 변호사(안동고 총동창회장)", "2024-01-22", 3],
      ["p03-7", "최진수 NH농협은행 경북본부장", "2024-01-22", 3],
      ["p03-10", "권영진 전 대구시장", "2024-01-22", 3],
      ["p03-13", "신규회원 김명호", "2024-01-22", 3],
      ["p03-14", "신규회원 장영환", "2024-01-22", 3],
      ["p03-12", "김원 원로회원 수필집 「공자는 미래학자인가」", "2024-01-22", 3],
      ["p03-1", "김원 원로회원", "2024-01-22", 3],
      ["p04-1", "경북발전협의회 발족 모임", "2024-01-22", 4],
      ["p04-2", "안동시 농축특산물 직거래장터 개장식", "2024-01-17", 4],
      ["p05-1", "이희범 한국정신문화재단 이사장", "2024-01-22", 5],
      ["p05-2", "정기총회 특강 — 김희곤 국립대한민국임시정부기념관장", "2024-01-19", 5],
      ["p05-10", "정기총회에 참석한 영가회 회원들", "2024-01-19", 5],
      ["p05-5", "정기총회에 참석한 영가회 회원들 (2)", "2024-01-19", 5],
      ["p06-1", "금경수 재경안동시향우회장", "2024-01-22", 6],
      ["p06-2", "재경안동시향우회 송년의 밤 행사", "2023-12-08", 6],
      ["p06-3", "재경안동시향우회 송년의 밤 참석자들", "2023-12-08", 6],
      ["p06-4", "제2차 안동시 투자유치자문위원회", "2023-12-06", 6],
      ["p07-2", "장원석 원로회원 기획인터뷰", "2024-01-22", 7],
      ["p07-1", "장원석 원로회원", "2024-01-22", 7],
      ["p07-3", "장원석 원로회원이 회원들에게 주려고 쓴 서예작품들", "2024-01-22", 7],
      ["p08-1", "정태주 국립안동대학교 총장", "2024-01-22", 8],
      ["p08-2", "김승종 일송김동삼선생기념사업회 학술이사", "2024-01-22", 8],
      ["p09-1", "김균식 경인매일 회장", "2024-01-22", 9],
      ["p09-4", "남승섭 前 한국정신문화재단 사무처장", "2024-01-22", 9],
      ["p10-1", "김대원 미술관장", "2024-01-22", 10],
      ["p10-2", "김대원 〈고산정〉, 2021년작", "2024-01-22", 10],
      ["p10-4", "김대원 〈만휴정〉, 2018년작", "2024-01-22", 10],
      ["p10-3", "김대원 〈백운정〉, 2020년작", "2024-01-22", 10],
      ["p10-5", "정윤호 前 안동MBC 보도국장", "2024-01-22", 10],
      ["p11-1", "이종섭 목우촌펫 부사장·철학박사", "2024-01-22", 11],
      ["p12-3", "이유대 영가회 사무총장", "2024-01-22", 12],
      ["p12-4", "의약품 원료 헴프로 재배중인 대마", "2024-01-22", 12],
      ["p12-5", "문종호 영가회 사무국장", "2024-01-22", 12],
    ];
    let pos89 = 0;
    for (const [file, title, takenAt, page] of photos89) {
      const url = `/archive-photos/hoebo/8-9/${file}.webp`;
      const has = await client.execute({
        sql: "SELECT 1 FROM photos WHERE image_url = ? LIMIT 1",
        args: [url],
      });
      if (has.rows.length === 0) {
        await client.execute({
          sql: "INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility) VALUES (?, ?, ?, ?, ?, ?, 'public')",
          args: [cat89Id, title, `《영가회보》 8-9호 (2024년 겨울호) ${page}면`, url, takenAt, pos89],
        });
      }
      pos89++;
    }
    await markMigration(client, "hoebo-8-9-restore-v1");
  }

  // 영가회보 8-10호(2024 봄호) 원문 복원: 27편 + 8-9호 장원석 인터뷰(사진 보강) 재시드, 지면 사진 갤러리 앨범
  if (!(await hasMigration(client, "hoebo-8-10-restore-v1"))) {
    const restored810: [string, string][] = [
      ["jachui", "hoebo-8-10-kim-hyeongdong-jaesun"],
      ["hyang", "hoebo-8-10-hahoe-seonyu"],
      ["jachui", "hoebo-8-10-andong-ingu-jujum"],
      ["moim", "hoebo-8-10-yecheon-tambang"],
      ["jachui", "hoebo-8-10-gohyangsarang-myeongyeae"],
      ["geul", "hoebo-8-10-nam-yeongchan-22dae"],
      ["jachui", "hoebo-8-10-sasang-choedae-yeoso-yadae"],
      ["jachui", "hoebo-8-10-hoewon-dongjeong-bueum"],
      ["geul", "hoebo-8-10-hwang-honggyu-special-column"],
      ["jachui", "hoebo-8-10-pyegyo-andong-shi-nae"],
      ["hyang", "hoebo-8-10-rakgojae-hahoe"],
      ["hyang", "hoebo-8-10-singonghang-cheoldo"],
      ["jachui", "hoebo-8-10-gyoyuk-baljeon-tukgu"],
      ["jachui", "hoebo-8-10-songgang-misulgwan"],
      ["geul", "hoebo-8-10-go-jaeseong-chulsanyul"],
      ["jachui", "hoebo-8-10-yecheon-baekjongwon"],
      ["jachui", "hoebo-8-10-andong-nonghyup-1-wi"],
      ["geul", "hoebo-8-10-kwon-hyeoksu-jeontong-munhwa"],
      ["jachui", "hoebo-8-10-kim-won-jisikin-seonbi"],
      ["geul", "hoebo-8-10-kwon-seokhwa-inuyeji"],
      ["geul", "hoebo-8-10-kim-seungjong-20segi-jung"],
      ["geul", "hoebo-8-10-jo-jeonghwan-sosangjin"],
      ["geul", "hoebo-8-10-andong-chunchu-makseur-mosk"],
      ["geul", "hoebo-8-10-toigye-hyeonpan-dosan"],
      ["geul", "hoebo-8-10-andong-hyanggyo"],
      ["geul", "hoebo-8-10-ryu-yeongcheol-ha"],
      ["jachui", "hoebo-8-10-yeongga-sosik"],
      ["jachui", "hoebo-8-9-jang-wonseok-changlip-juyeok"],
    ];
    for (const [chapter, slug] of restored810) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }

    await client.execute({
      sql: "INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position) VALUES (?, ?, ?, ?, ?)",
      args: ["영가회보 8-10호 (2024 봄호)", "hoebo-8-10", "2024년 4월 17일 발행 《영가회보》 8-10호 지면에 실린 사진", "/archive-photos/hoebo/8-10/p01-7.webp", 109],
    });
    const cat810 = await client.execute({
      sql: "SELECT id FROM photo_categories WHERE slug = ?",
      args: ["hoebo-8-10"],
    });
    const cat810Id = Number(cat810.rows[0].id);
    const photos810: [string, string, string, number][] = [
      ["p01-6", "김형동 국민의힘 의원", "2024-04-17", 1],
      ["p01-7", "안동선유줄불놀이 2023년 시연회 모습 (안동시 제공)", "2024-04-17", 1],
      ["p01-5", "안동 고향사랑 '명예愛전당' 제막식", "2024-03-28", 1],
      ["p01-4", "예천 초간정", "2024-04-17", 1],
      ["p02-1", "남영찬 법무법인 클라스한결 대표변호사", "2024-04-17", 2],
      ["p02-2", "제22대 총선 당선인 — 조은희 (서울 서초갑, 영가회원)", "2024-04-17", 2],
      ["p02-3", "제22대 총선 당선인 — 권영진 (대구 달서병, 영가회 명예회원)", "2024-04-17", 2],
      ["p02-4", "제22대 총선 당선인 — 임종득 (영주·영양·봉화)", "2024-04-17", 2],
      ["p02-5", "제22대 총선 당선인 — 임이자 (상주·문경)", "2024-04-17", 2],
      ["p02-6", "제22대 총선 당선인 — 박형수 (의성·청송·영덕·울진)", "2024-04-17", 2],
      ["p02-7", "안동 벚꽃 명소로 손꼽히는 월영교에서 천리천을 잇는 산책로. 오른쪽 낙동강 건너가 영호루 (안동시 제공)", "2024-04-17", 2],
      ["p03-2", "강의국 한국도슨트협회장", "2024-04-17", 3],
      ["p03-3", "권기익 안동시의회의장", "2024-04-17", 3],
      ["p03-4", "류광준 과학기술혁신본부장", "2024-04-17", 3],
      ["p03-5", "류상번 박약회 서울지회장", "2024-04-17", 3],
      ["p03-7", "박규희 전 농협중앙회 조합감사위원장", "2024-04-17", 3],
      ["p03-6", "이동필 농촌살리기현장네트워크 이사장", "2024-04-17", 3],
      ["p03-8", "이인용 전 삼성전자 CR담당 사장", "2024-04-17", 3],
      ["p03-9", "이재환 안동시시설관리공단 이사장", "2024-04-17", 3],
      ["p03-13", "황현탁 전 주일한국대사관 홍보공사", "2024-04-17", 3],
      ["p03-12", "황현탁 자전적 산문 『세상구경』 표지", "2024-04-17", 3],
      ["p04-1", "한옥호텔 '락고재 하회' 외부", "2024-04-17", 4],
      ["p04-2", "송강미술관 전시실 내부", "2024-04-17", 4],
      ["p05-1", "김봉구 고려대 명예교수·영가회 전 회장", "2024-04-17", 5],
      ["p06-1", "권세준 예천군문화원 이사·문학박사", "2024-04-17", 6],
      ["p06-2", "영가회 2024년 제1차 이사회", "2024-04-02", 6],
      ["p07-2", "김원 원로회원 기획인터뷰", "2024-04-17", 7],
      ["p07-1", "고택 앞에서 문상부 영가회장(왼쪽)과 김원 원로회원", "2024-04-17", 7],
      ["p08-2", "권석환 안동문화원장", "2024-04-17", 8],
      ["p08-1", "김승종 일송김동삼선생기념사업회 학술이사", "2024-04-17", 8],
      ["p09-2", "조봉환 영가경제연구원 원장", "2024-04-17", 9],
      ["p09-1", "정윤호 前 안동MBC 보도국장", "2024-04-17", 9],
      ["p10-1", "김호태 안동문화지킴이 이사장", "2024-04-17", 10],
      ["p10-2", "도산서당 현판 '陶山書堂'", "2024-04-17", 10],
      ["p10-8", "도산서당 전경", "2024-04-17", 10],
      ["p10-5", "도산서당 현판 글씨 '陶'", "2024-04-17", 10],
      ["p10-4", "도산서당 현판 글씨 '山'", "2024-04-17", 10],
      ["p10-3", "도산서당 현판 '山'자 아래 획 확대", "2024-04-17", 10],
      ["p10-7", "도산서당 현판 글씨 '書'", "2024-04-17", 10],
      ["p10-6", "도산서당 현판 글씨 '堂'", "2024-04-17", 10],
      ["p10-9", "장의한 안동향교 교무부장", "2024-04-17", 10],
      ["p11-1", "이종섭 목우촌펫 부사장·철학박사", "2024-04-17", 11],
      ["p11-2", "김경식 영가골프회 운영위원장·골프칼럼니스트", "2024-04-17", 11],
      ["p12-5", "이유대 영가회 사무총장", "2024-04-17", 12],
      ["p12-3", "문종호 영가회 사무국장", "2024-04-17", 12],
    ];
    let pos810 = 0;
    for (const [file, title, takenAt, page] of photos810) {
      const url = `/archive-photos/hoebo/8-10/${file}.webp`;
      const has = await client.execute({
        sql: "SELECT 1 FROM photos WHERE image_url = ? LIMIT 1",
        args: [url],
      });
      if (has.rows.length === 0) {
        await client.execute({
          sql: "INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility) VALUES (?, ?, ?, ?, ?, ?, 'public')",
          args: [cat810Id, title, `《영가회보》 8-10호 (2024년 봄호) ${page}면`, url, takenAt, pos810],
        });
      }
      pos810++;
    }
    await markMigration(client, "hoebo-8-10-restore-v1");
  }

  // 회장 인사말 — 새해 인사 표현 삭제(연중 읽히는 글). 행을 지워 .md 에서 다시 시드.
  if (!(await hasMigration(client, "greeting-newyear-fix-v1"))) {
    await client.execute({
      sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
      args: ["yeongi", "hoejang-insa"],
    });
    await markMigration(client, "greeting-newyear-fix-v1");
  }

  // 갤러리 카테고리 단순화 — 호수별 앨범 10개(hoebo-8-1…8-10)를 〈영가회보〉 한 앨범으로 합친다.
  // 사진 설명에 이미 "《영가회보》 8-N호 (…) N면" 이 들어 있어 호수 구분은 그대로 남는다.
  if (!(await hasMigration(client, "gallery-merge-hoebo-v1"))) {
    await client.execute({
      sql: `INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position)
            VALUES (?, ?, ?, ?, ?)`,
      args: [
        "영가회보",
        "hoebo",
        "《영가회보》 지면에 실린 사진 — 8-1호(2022 겨울호)부터 호수 순서대로",
        "/archive-photos/hoebo/8-1/p01-1.webp",
        20,
      ],
    });
    const merged = await client.execute({
      sql: "SELECT id FROM photo_categories WHERE slug = ?",
      args: ["hoebo"],
    });
    const mergedId = Number(merged.rows[0].id);

    // 호수 순서(8-1 → 8-10)대로 이어 붙이며 position 을 다시 매긴다.
    let pos = 0;
    for (let n = 1; n <= 10; n++) {
      const slug = `hoebo-8-${n}`;
      const cat = await client.execute({
        sql: "SELECT id FROM photo_categories WHERE slug = ?",
        args: [slug],
      });
      if (cat.rows.length === 0) continue;
      const oldId = Number(cat.rows[0].id);
      const photos = await client.execute({
        sql: "SELECT id FROM photos WHERE category_id = ? ORDER BY position, id",
        args: [oldId],
      });
      for (const row of photos.rows) {
        await client.execute({
          sql: "UPDATE photos SET category_id = ?, position = ? WHERE id = ?",
          args: [mergedId, pos, Number(row.id)],
        });
        pos++;
      }
      await client.execute({
        sql: "DELETE FROM photo_categories WHERE id = ?",
        args: [oldId],
      });
    }
    await markMigration(client, "gallery-merge-hoebo-v1");
  }

  // 2024~2026년 행사 사진 — 〈행사〉 앨범에 추가(대표 컷만 추림).
  if (!(await hasMigration(client, "gallery-events-2024-2026-v1"))) {
    const cat = await client.execute({
      sql: "SELECT id FROM photo_categories WHERE slug = ?",
      args: ["haengsa"],
    });
    if (cat.rows.length > 0) {
      const catId = Number(cat.rows[0].id);
      const maxPos = await client.execute({
        sql: "SELECT COALESCE(MAX(position), -1) AS p FROM photos WHERE category_id = ?",
        args: [catId],
      });
      let pos = Number(maxPos.rows[0].p) + 1;
      const eventPhotos: [string, string, string][] = [
        ["2024-01-19-01.jpg", "2024년 정기총회", "2024-01-19"],
        ["2024-01-19-02.jpg", "2024년 정기총회", "2024-01-19"],
        ["2024-01-19-03.jpg", "2024년 정기총회", "2024-01-19"],
        ["2024-01-19-04.jpg", "2024년 정기총회", "2024-01-19"],
        ["2024-01-19-05.jpg", "2024년 정기총회", "2024-01-19"],
        ["2024-01-19-06.jpg", "2024년 정기총회", "2024-01-19"],
        ["2024-01-19-07.jpg", "2024년 정기총회", "2024-01-19"],
        ["2024-01-19-08.jpg", "2024년 정기총회", "2024-01-19"],
        ["2024-01-19-09.jpg", "2024년 정기총회", "2024-01-19"],
        ["2024-01-19-10.jpg", "2024년 정기총회", "2024-01-19"],
        ["2024-02-29-01.jpg", "2024년 2월 영가회 모임", "2024-02-29"],
        ["2024-02-29-02.jpg", "2024년 2월 영가회 모임", "2024-02-29"],
        ["2025-02-07-01.jpg", "2025년 신년회 및 이·취임식", "2025-02-07"],
        ["2025-02-07-02.jpg", "2025년 신년회 및 이·취임식", "2025-02-07"],
        ["2025-02-07-03.jpg", "2025년 신년회 및 이·취임식", "2025-02-07"],
        ["2025-02-07-04.jpg", "2025년 신년회 및 이·취임식", "2025-02-07"],
        ["2025-02-07-05.jpg", "2025년 신년회 및 이·취임식", "2025-02-07"],
        ["2025-02-07-06.jpg", "2025년 신년회 및 이·취임식", "2025-02-07"],
        ["2025-02-07-07.jpg", "2025년 신년회 및 이·취임식", "2025-02-07"],
        ["2025-02-07-08.jpg", "2025년 신년회 및 이·취임식", "2025-02-07"],
        ["2025-02-07-09.jpg", "2025년 신년회 및 이·취임식", "2025-02-07"],
        ["2025-02-07-10.jpg", "2025년 신년회 및 이·취임식", "2025-02-07"],
        ["2025-02-15-01.jpg", "영가회 제1차 운영협의회", "2025-02-15"],
        ["2025-02-15-02.jpg", "영가회 제1차 운영협의회", "2025-02-15"],
        ["2025-02-15-03.jpg", "영가회 제1차 운영협의회", "2025-02-15"],
        ["2025-03-07-01.jpg", "사단법인 설립 창립총회 및 이사회", "2025-03-07"],
        ["2025-03-07-02.jpg", "사단법인 설립 창립총회 및 이사회", "2025-03-07"],
        ["2025-03-07-03.jpg", "사단법인 설립 창립총회 및 이사회", "2025-03-07"],
        ["2025-03-07-04.jpg", "사단법인 설립 창립총회 및 이사회", "2025-03-07"],
        ["2025-03-07-05.jpg", "사단법인 설립 창립총회 및 이사회", "2025-03-07"],
        ["2025-03-07-06.jpg", "사단법인 설립 창립총회 및 이사회", "2025-03-07"],
        ["2025-03-07-07.jpg", "사단법인 설립 창립총회 및 이사회", "2025-03-07"],
        ["2025-03-07-08.jpg", "사단법인 설립 창립총회 및 이사회", "2025-03-07"],
        ["2025-03-07-09.jpg", "사단법인 설립 창립총회 및 이사회", "2025-03-07"],
        ["2025-03-07-10.jpg", "사단법인 설립 창립총회 및 이사회", "2025-03-07"],
        ["2025-04-23-01.jpg", "원로회원 모임", "2025-04-23"],
        ["2025-04-23-02.jpg", "원로회원 모임", "2025-04-23"],
        ["2025-04-23-03.jpg", "원로회원 모임", "2025-04-23"],
        ["2025-04-23-04.jpg", "원로회원 모임", "2025-04-23"],
        ["2025-04-23-05.jpg", "원로회원 모임", "2025-04-23"],
        ["2025-04-23-06.jpg", "원로회원 모임", "2025-04-23"],
        ["2025-04-23-07.jpg", "원로회원 모임", "2025-04-23"],
        ["2025-04-23-08.jpg", "원로회원 모임", "2025-04-23"],
        ["2025-04-23-09.jpg", "원로회원 모임", "2025-04-23"],
        ["2025-06-18-01.jpg", "신입회원 환영회", "2025-06-18"],
        ["2025-06-18-02.jpg", "신입회원 환영회", "2025-06-18"],
        ["2025-06-18-03.jpg", "신입회원 환영회", "2025-06-18"],
        ["2025-06-18-04.jpg", "신입회원 환영회", "2025-06-18"],
        ["2025-06-18-05.jpg", "신입회원 환영회", "2025-06-18"],
        ["2025-06-18-06.jpg", "신입회원 환영회", "2025-06-18"],
        ["2025-09-01-01.jpg", "이사회 및 운영위원회", "2025-09-01"],
        ["2025-09-01-02.jpg", "이사회 및 운영위원회", "2025-09-01"],
        ["2025-09-01-03.jpg", "이사회 및 운영위원회", "2025-09-01"],
        ["2025-09-01-04.jpg", "이사회 및 운영위원회", "2025-09-01"],
        ["2025-09-10-01.jpg", "영가포럼 — 국회", "2025-09-10"],
        ["2025-09-10-02.jpg", "영가포럼 — 국회", "2025-09-10"],
        ["2025-09-10-03.jpg", "영가포럼 — 국회", "2025-09-10"],
        ["2025-09-10-04.jpg", "영가포럼 — 국회", "2025-09-10"],
        ["2025-09-10-05.jpg", "영가포럼 — 국회", "2025-09-10"],
        ["2025-09-10-06.jpg", "영가포럼 — 국회", "2025-09-10"],
        ["2025-09-10-07.jpg", "영가포럼 — 국회", "2025-09-10"],
        ["2025-09-10-08.jpg", "영가포럼 — 국회", "2025-09-10"],
        ["2025-09-10-09.jpg", "영가포럼 — 국회", "2025-09-10"],
        ["2025-09-10-10.jpg", "영가포럼 — 국회", "2025-09-10"],
        ["2025-10-15-01.jpg", "원로회원 간담회", "2025-10-15"],
        ["2025-10-15-02.jpg", "원로회원 간담회", "2025-10-15"],
        ["2025-10-15-03.jpg", "원로회원 간담회", "2025-10-15"],
        ["2025-10-15-04.jpg", "원로회원 간담회", "2025-10-15"],
        ["2025-10-15-05.jpg", "원로회원 간담회", "2025-10-15"],
        ["2025-10-15-06.jpg", "원로회원 간담회", "2025-10-15"],
        ["2025-10-15-07.jpg", "원로회원 간담회", "2025-10-15"],
        ["2025-10-15-08.jpg", "원로회원 간담회", "2025-10-15"],
        ["2025-10-15-09.jpg", "원로회원 간담회", "2025-10-15"],
        ["2025-11-04-01.jpg", "제4차 운영위원회", "2025-11-04"],
        ["2025-11-04-02.jpg", "제4차 운영위원회", "2025-11-04"],
        ["2025-11-04-03.jpg", "제4차 운영위원회", "2025-11-04"],
        ["2025-11-04-04.jpg", "제4차 운영위원회", "2025-11-04"],
        ["2026-01-07-01.jpg", "제49차 신년인사회", "2026-01-07"],
        ["2026-01-07-02.jpg", "제49차 신년인사회", "2026-01-07"],
        ["2026-01-07-03.jpg", "제49차 신년인사회", "2026-01-07"],
        ["2026-01-07-04.jpg", "제49차 신년인사회", "2026-01-07"],
        ["2026-01-07-05.jpg", "제49차 신년인사회", "2026-01-07"],
        ["2026-01-07-06.jpg", "제49차 신년인사회", "2026-01-07"],
        ["2026-01-07-07.jpg", "제49차 신년인사회", "2026-01-07"],
        ["2026-01-07-08.jpg", "제49차 신년인사회", "2026-01-07"],
        ["2026-01-07-09.jpg", "제49차 신년인사회", "2026-01-07"],
        ["2026-01-07-10.jpg", "제49차 신년인사회", "2026-01-07"],
        ["2026-01-07-11.jpg", "제49차 신년인사회", "2026-01-07"],
        ["2026-03-19-01.jpg", "중국 문화탐방", "2026-03-19"],
        ["2026-03-19-02.jpg", "중국 문화탐방", "2026-03-19"],
        ["2026-03-19-03.jpg", "중국 문화탐방", "2026-03-19"],
        ["2026-03-19-04.jpg", "중국 문화탐방", "2026-03-19"],
        ["2026-03-19-05.jpg", "중국 문화탐방", "2026-03-19"],
        ["2026-03-19-06.jpg", "중국 문화탐방", "2026-03-19"],
        ["2026-03-19-07.jpg", "중국 문화탐방", "2026-03-19"],
        ["2026-03-19-08.jpg", "중국 문화탐방", "2026-03-19"],
        ["2026-03-19-09.jpg", "중국 문화탐방", "2026-03-19"],
        ["2026-03-19-10.jpg", "중국 문화탐방", "2026-03-19"],
        ["2026-03-19-11.jpg", "중국 문화탐방", "2026-03-19"],
        ["2026-05-27-01.jpg", "영가회 운영협의회", "2026-05-27"],
        ["2026-05-27-02.jpg", "영가회 운영협의회", "2026-05-27"],
        ["2026-05-27-03.jpg", "영가회 운영협의회", "2026-05-27"],
        ["2026-05-27-04.jpg", "영가회 운영협의회", "2026-05-27"],
        ["2026-06-24-01.jpg", "신입회원 환영회 및 제5회 영가포럼", "2026-06-24"],
        ["2026-06-24-02.jpg", "신입회원 환영회 및 제5회 영가포럼", "2026-06-24"],
        ["2026-06-24-03.jpg", "신입회원 환영회 및 제5회 영가포럼", "2026-06-24"],
        ["2026-06-24-04.jpg", "신입회원 환영회 및 제5회 영가포럼", "2026-06-24"],
        ["2026-06-24-05.jpg", "신입회원 환영회 및 제5회 영가포럼", "2026-06-24"],
        ["2026-06-24-06.jpg", "신입회원 환영회 및 제5회 영가포럼", "2026-06-24"],
        ["2026-06-24-07.jpg", "신입회원 환영회 및 제5회 영가포럼", "2026-06-24"],
        ["2026-06-24-08.jpg", "신입회원 환영회 및 제5회 영가포럼", "2026-06-24"],
        ["2026-06-24-09.jpg", "신입회원 환영회 및 제5회 영가포럼", "2026-06-24"],
        ["2026-06-24-10.jpg", "신입회원 환영회 및 제5회 영가포럼", "2026-06-24"],
        ["2026-06-24-11.jpg", "신입회원 환영회 및 제5회 영가포럼", "2026-06-24"],
        ["2026-06-24-12.jpg", "신입회원 환영회 및 제5회 영가포럼", "2026-06-24"],
        ["2026-06-24-13.jpg", "신입회원 환영회 (추가)", "2026-06-24"],
        ["2026-06-24-14.jpg", "신입회원 환영회 (추가)", "2026-06-24"],
        ["2026-06-24-15.jpg", "신입회원 환영회 (추가)", "2026-06-24"],
        ["2026-06-24-16.jpg", "신입회원 환영회 (추가)", "2026-06-24"],
      ];
      for (const [file, title, date] of eventPhotos) {
        const url = `/archive-photos/events/${file}`;
        const has = await client.execute({
          sql: "SELECT 1 FROM photos WHERE image_url = ? LIMIT 1",
          args: [url],
        });
        if (has.rows.length === 0) {
          const [y, m, d] = date.split("-");
          await client.execute({
            sql: "INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility) VALUES (?, ?, ?, ?, ?, ?, 'public')",
            args: [
              catId,
              title,
              `${y}년 ${Number(m)}월 ${Number(d)}일 · ${title}`,
              url,
              date,
              pos++,
            ],
          });
        }
      }
    }
    await markMigration(client, "gallery-events-2024-2026-v1");
  }

  // 행사 장 정리 — 같은 탐방을 다룬 세 편을 한 편으로 합치고,
  // 영가회와 상관없는 외부 행사·향우회 행사 기사를 내린다.
  if (!(await hasMigration(client, "moim-cleanup-2026-09-v1"))) {
    const takedown: [string, string][] = [
      ["moim", "hoebo-9-4-mui-san-tambang"],
      ["moim", "hoebo-9-5-mui-san-tambang-ki-sang"],
      ["moim", "hoebo-9-4-jaegyeong-songnyeon-cheyuk"],
      ["moim", "hoebo-9-4-21segi-inmun-forum"],
      ["moim", "hoebo-9-4-girayeon-yangroyeon"],
      ["moim", "hoebo-9-5-hoejae-gwihyang-6"],
      ["moim", "hoebo-8-11-jaegyeong-andong-cheyuk"],
      ["moim", "hoebo-8-9-jaegyeong-hyangwoo-1000"],
      ["moim", "hoebo-8-5-jaegyeong-hyangwoo-songnyeon"],
      ["saram", "hoebo-9-4-kemu-gyeongsu-baljaeon"],
    ];
    for (const [chapter, slug] of takedown) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
      await client.execute({
        sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES (?, ?)",
        args: [chapter, slug],
      });
    }

    // 합친 글은 파일에서 다시 시드되도록 행만 지운다.
    await client.execute({
      sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
      args: ["moim", "hoebo-9-5-mui-san-bonghang"],
    });
    await client.execute({
      sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
      args: ["geul", "hoebo-9-5-toigye-mui-san-tambang-sang"],
    });
    await markMigration(client, "moim-cleanup-2026-09-v1");
  }

  // 같은 행사를 다룬 글을 한 편으로 합치고, 합쳐진 쪽을 내린다.
  if (!(await hasMigration(client, "moim-merge-2026-09-v2"))) {
    const mergedAway: [string, string][] = [
      ["moim", "hoebo-9-4-jeonggi-chonghoe-2026"],
      ["moim", "hoebo-9-4-jeonggi-chonghoe-imomo"],
      ["moim", "hoebo-9-1-jeonggi-chonghoe-200"],
      ["moim", "hoebo-8-13-jeonggi-chonghoe-yego"],
      ["moim", "hoebo-9-3-yeongga-forum-2cha-soju"],
      ["moim", "hoebo-9-3-yeongga-forum-teukjip"],
      ["moim", "hoebo-9-2-yeongga-forum-2cha-9wol"],
      ["moim", "hoebo-9-2-yeongga-forum-1cha"],
      ["moim", "2024-jeonggi-chonghoe"],
      ["moim", "hoebo-8-9-jeonggi-chonghoe-imomo"],
      ["moim", "hoebo-8-11-yecheon-tambang-300"],
    ];
    for (const [chapter, slug] of mergedAway) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
      await client.execute({
        sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES (?, ?)",
        args: [chapter, slug],
      });
    }
    // 합쳐서 내용이 바뀐 글은 파일에서 다시 시드되도록 행만 지운다.
    const reseed = [
      "9dae-2026-sinnyeon-chonghoe-49",
      "9dae-2025-jeonggi-chonghoe",
      "9dae-2025-forum-2",
      "9dae-2025-forum-1",
      "hoebo-8-10-yecheon-tambang",
      "hoebo-8-9-jeonggi-chonghoe",
    ];
    for (const slug of reseed) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: ["moim", slug],
      });
    }
    await markMigration(client, "moim-merge-2026-09-v2");
  }

  // 말투 정리 — 반복되던 상투적 표현을 걷어낸 글을 파일에서 다시 시드한다.
  if (!(await hasMigration(client, "tone-cleanup-2026-09-v1"))) {
    const retoned: [string, string][] = [
      ["geul", "geul-2008-haeoe-tambang"],
      ["geul", "geul-40junyeon-bucheo"],
      ["geul", "geul-andong-cheonbyeonggyu"],
      ["geul", "geul-andong-hyanggi"],
      ["geul", "geul-andong-saramdeul"],
      ["geul", "geul-bam-gongbang"],
      ["geul", "geul-don-daehayeo"],
      ["geul", "geul-eunsa-dubun"],
      ["geul", "geul-geumgangsan-heunjeok"],
      ["geul", "geul-geunariomyeon"],
      ["geul", "geul-geupbyeon-noblesse"],
      ["geul", "geul-hyangno-bonghyang"],
      ["geul", "geul-ingtae-yangchanseok"],
      ["geul", "geul-jingbirok-opera"],
      ["geul", "geul-nameun-mal-gangminchang"],
      ["geul", "geul-naneun-nuguinga"],
      ["geul", "geul-saibi-noblesse"],
      ["geul", "geul-saraganeun-geosida"],
      ["geul", "geul-ungbu-eoneo"],
      ["geul", "geul-yangtaek-eumtaek"],
      ["geul", "hoebo-8-1-chumo-kum-changtae"],
      ["geul", "hoebo-8-10-kwon-hyeoksu-jeontong-munhwa"],
      ["geul", "hoebo-8-11-20segi-andong-ha"],
      ["geul", "hoebo-8-11-andong-brand-eodikkaji"],
      ["geul", "hoebo-8-11-andong-chunchu-mosk-yeon"],
      ["geul", "hoebo-8-11-chunwoo-sewi"],
      ["geul", "hoebo-8-11-glil-bae-chul"],
      ["geul", "hoebo-8-11-ham-eunchang-daebeopwon"],
      ["geul", "hoebo-8-11-saeae-chumo-munhwajae"],
      ["geul", "hoebo-8-11-toigye-hyeonpan-2"],
      ["geul", "hoebo-8-11-yecheon-bongwhang"],
      ["geul", "hoebo-8-12-andong-chunchu-bukpung"],
      ["geul", "hoebo-8-12-andong-kim-myeongmunjip"],
      ["geul", "hoebo-8-12-hwang-mansu-jedohwa"],
      ["geul", "hoebo-8-12-kim-jasook-jibang-somyeol"],
      ["geul", "hoebo-8-12-lee-huibeom-gukje-jilseo"],
      ["geul", "hoebo-8-12-yeoneo-bonneung"],
      ["geul", "hoebo-8-13-andong-chunchu-gulgomanju"],
      ["geul", "hoebo-8-13-andong-saturi-yeoga"],
      ["geul", "hoebo-8-13-bittweo-jin-gachigwan"],
      ["geul", "hoebo-8-13-boicha-haengbok"],
      ["geul", "hoebo-8-13-cheongyangsan-meok-but"],
      ["geul", "hoebo-8-13-keum-gyeongsu-andong-nongsanmul"],
      ["geul", "hoebo-8-13-kim-gwangho-gyoman"],
      ["geul", "hoebo-8-13-leeyuksa-baekma-chooin"],
      ["geul", "hoebo-8-13-yunsangbu-songgu"],
      ["geul", "hoebo-8-7-kwon-yeongcheol-renaissance"],
      ["geul", "hoebo-8-8-kim-yeongsik-kwon-yeongsik-interview"],
      ["geul", "hoebo-8-8-kwon-sejun-yecheon-doyak"],
      ["geul", "hoebo-9-1-andong-chunchu-jusikhoesa"],
      ["geul", "hoebo-9-1-andong-kwon-myeongmun"],
      ["geul", "hoebo-9-1-bak-daeseop-wiim-insa"],
      ["geul", "hoebo-9-1-cheongyangsan-ha"],
      ["geul", "hoebo-9-1-kim-jasook-signal"],
      ["geul", "hoebo-9-1-kwon-giseong-ijae-andong-bongsa"],
      ["geul", "hoebo-9-1-kwon-yugyeong-tonghap-nonri"],
      ["geul", "hoebo-9-1-leeyuksa-ha"],
      ["geul", "hoebo-9-2-andong-sanbul-ihu-jaegeon"],
      ["geul", "hoebo-9-2-bak-jangsoo-sanbul-baljeon"],
      ["geul", "hoebo-9-2-kim-jisook-namgin-geot"],
      ["geul", "hoebo-9-2-scotch-whisky-andong-soju"],
      ["geul", "hoebo-9-2-seoyunhui-yesul-misul"],
      ["geul", "hoebo-9-3-andong-chunchu-cheoldo-yukro"],
      ["geul", "hoebo-9-3-andong-gije-myoje"],
      ["geul", "hoebo-9-3-jeontong-bareu-ihae"],
      ["geul", "hoebo-9-3-kbs-uimaedong"],
      ["geul", "hoebo-9-3-kwon-minyeong-uidae"],
      ["geul", "hoebo-9-4-iy-saryong-seoae"],
      ["geul", "hoebo-9-4-lee-sang-hyeok-eomma"],
      ["geul", "hoebo-9-4-saturi-bumonim"],
      ["geul", "hoebo-9-5-bukbukwon-simjang"],
      ["geul", "hoebo-9-5-jinyeo-jeungyeo"],
      ["geul", "hoebo-9-5-nongji-jeongchaek-iyong-sang"],
      ["geul", "hoebo-9-5-nosa-sangsikjeok-ihae"],
      ["geul", "hoebo-9-5-toigye-mui-san-tambang-sang"],
      ["hyang", "andong-bakmulgwan"],
      ["hyang", "andong-bongjeongsa"],
      ["hyang", "andong-byeongsan-seowon"],
      ["hyang", "andong-gukhak-jinhungwon"],
      ["hyang", "andong-heonjang"],
      ["hyang", "andong-hyeonhwang"],
      ["hyang", "andong-im-nak-yun-sison"],
      ["hyang", "andong-imcheonggak-haksang"],
      ["hyang", "andong-iran"],
      ["hyang", "andong-jayeon-myeongseung"],
      ["hyang", "andong-jeontap-seokbul"],
      ["hyang", "andong-sangjingmul"],
      ["hyang", "andong-seonbi-jeongsin"],
      ["hyang", "andong-taesamyo-hyanggyo"],
      ["hyang", "andong-yeoksa-inmul"],
      ["hyang", "hoebo-8-11-bio-tukhwa-danji"],
      ["hyang", "hoebo-8-11-imha-doneulle"],
      ["hyang", "hoebo-8-11-wolyeong-gwangwang-1wi"],
      ["hyang", "hoebo-8-12-andong-jangteo-seoul"],
      ["hyang", "hoebo-8-12-cheoldo-inteura"],
      ["hyang", "hoebo-8-12-jjimdak-andong-soju"],
      ["hyang", "hoebo-8-12-stanford-hotel"],
      ["hyang", "hoebo-8-12-talchum-10wol"],
      ["hyang", "hoebo-8-13-cheoldo-50peo-halin"],
      ["hyang", "hoebo-8-13-ktx-1si-45bun"],
      ["hyang", "hoebo-9-1-2026-dongasia-munhwa-dosi"],
      ["hyang", "hoebo-9-1-andong-goyu-teuksaek"],
      ["hyang", "hoebo-9-1-hahoe-wolyeong-30seon"],
      ["hyang", "hoebo-9-1-misik-vault-jeontongju"],
      ["hyang", "hoebo-9-2-andong-jeonju-munhwa-yusan"],
      ["hyang", "hoebo-9-4-andong-myeongdang"],
      ["hyang", "hoebo-9-4-bongjeongsa-manseru"],
      ["hyang", "hoebo-9-4-cheonyong-jongga"],
      ["hyang", "hoebo-9-4-dosan-gosanjeong"],
      ["hyang", "hoebo-9-4-jeontongju-mirae"],
      ["hyang", "hoebo-9-4-pungsanryu"],
      ["hyang", "hoebo-9-5-andong-mat-gaaju"],
      ["hyang", "hoebo-9-5-pungsangim"],
      ["hyang", "yeongga-hyang-uimi"],
      ["jachui", "hoebo-8-11-andong-3dae-tukgu"],
      ["jachui", "hoebo-8-11-andong-dae-gukrip"],
      ["jachui", "hoebo-8-11-andong-ingu-881-jeungga"],
      ["jachui", "hoebo-8-11-andong-talchum-k-festival"],
      ["jachui", "hoebo-8-11-gyeongbuk-daegu-tonghap"],
      ["jachui", "hoebo-8-11-hoewon-dongjeong"],
      ["jachui", "hoebo-8-11-imcheonggak-bokwon"],
      ["jachui", "hoebo-8-11-kwon-jeongdal-interview"],
      ["jachui", "hoebo-8-11-lee-huibeom-bimangnok"],
      ["jachui", "hoebo-8-11-yeongga-sosik"],
      ["jachui", "hoebo-8-12-2024-bio-expo"],
      ["jachui", "hoebo-8-12-andong-cheongsonyeon-bakmulgwan"],
      ["jachui", "hoebo-8-12-andong-yeoksa-tonghap-jiwon"],
      ["jachui", "hoebo-8-12-gieophagi-andong"],
      ["jachui", "hoebo-8-12-gohyangsarang-dapryesangpum"],
      ["jachui", "hoebo-8-12-hoewon-dongjeong"],
      ["jachui", "hoebo-8-12-kwon-hangi-noblesse"],
      ["jachui", "hoebo-8-12-lee-jonghun-wonjeon"],
      ["jachui", "hoebo-8-12-yeongga-sosik"],
      ["jachui", "hoebo-8-13-2024-munhwasang-seonhaengsang"],
      ["jachui", "hoebo-8-13-andong-sanrim-kyowon"],
      ["jachui", "hoebo-8-13-chajeonnori-daetongryeong"],
      ["jachui", "hoebo-8-13-eulsa-saehae-hwiho"],
      ["jachui", "hoebo-8-13-gukrip-uidae-toron"],
      ["jachui", "hoebo-8-13-heungkuk-50nyeon"],
      ["jachui", "hoebo-8-13-hoewon-dongjeong-musical-jingyo"],
      ["jachui", "hoebo-8-13-kim-gichang-ceo"],
      ["jachui", "hoebo-8-13-park-jeonghui-dongsang"],
      ["jachui", "hoebo-8-13-tonghap-bukbu-banbal"],
      ["jachui", "hoebo-8-13-yeongga-sosik"],
      ["jachui", "hoebo-8-7-hoewon-dongjeong"],
      ["jachui", "hoebo-8-7-yeongga-sosik"],
      ["jachui", "hoebo-9-1-2025-andong-1300eok"],
      ["jachui", "hoebo-9-1-bak-daeseop-9dae"],
      ["jachui", "hoebo-9-1-beopin-jagchu"],
      ["jachui", "hoebo-9-1-kwon-seokhwan-jeontong-bogo"],
      ["jachui", "hoebo-9-1-sanbul-seongkeum"],
      ["jachui", "hoebo-9-1-seokjeon-marichigo"],
      ["jachui", "hoebo-9-1-toigye-gwihyang-chwiso"],
      ["jachui", "hoebo-9-1-yeongga-sosik"],
      ["jachui", "hoebo-9-1-yeongga-tambang-hanil-gi"],
      ["jachui", "hoebo-9-1-yeoyu-gonggan-6wi"],
      ["jachui", "hoebo-9-2-3eok-8000-jeondal"],
      ["jachui", "hoebo-9-2-andong-ingu-2nyeon"],
      ["jachui", "hoebo-9-2-buhoejang-4myeong"],
      ["jachui", "hoebo-9-2-hoewon-dongjeong"],
      ["jachui", "hoebo-9-2-lee-daehyeong-network"],
      ["jachui", "hoebo-9-2-sanbul-geukbok-hanmaeum"],
      ["jachui", "hoebo-9-2-yeongga-sosik"],
      ["jachui", "hoebo-9-3-48nyeon-beopinhwa"],
      ["jachui", "hoebo-9-3-donghoon-50nyeon"],
      ["jachui", "hoebo-9-3-gyeongbuk-buss-jiwon"],
      ["jachui", "hoebo-9-3-hoewon-jarang-kim-gwangsoo"],
      ["jachui", "hoebo-9-3-sanbul-teukbeopbeop"],
      ["jachui", "hoebo-9-3-soju-jjimdak-hanil"],
      ["jachui", "hoebo-9-3-yeongga-sosik-saechulbal"],
      ["jachui", "hoebo-9-3-yeongga-sosik"],
      ["jachui", "hoebo-9-4-2025-gohyangsarang-yeokdaechoedae"],
      ["jachui", "hoebo-9-4-6wol-seongeo"],
      ["jachui", "hoebo-9-4-andong-chunchu-gyeongbukseon"],
      ["jachui", "hoebo-9-4-andongsi-tujayuchi"],
      ["jachui", "hoebo-9-4-bak-yak-hoe-gobgogo"],
      ["jachui", "hoebo-9-4-bumamin-seohun"],
      ["jachui", "hoebo-9-4-geonguk-hunjang"],
      ["jachui", "hoebo-9-4-ktx-jungang-jeungphyeon"],
      ["jachui", "hoebo-9-4-kwon-gichang-sinjeong"],
      ["jachui", "hoebo-9-4-toigye-gwihyang-3wol"],
      ["jachui", "hoebo-9-4-tonghap-geonuiseo"],
      ["jachui", "hoebo-9-4-uidae-gukripsinseol"],
      ["jachui", "hoebo-9-4-walyeongjinryeong-geumsang"],
      ["jachui", "hoebo-9-4-yeongga-sosik"],
      ["jachui", "hoebo-9-5-6-3-seongeo-3myeong"],
      ["jachui", "hoebo-9-5-andong-hyanggyo-jeongtaeryeonggyeong"],
      ["jachui", "hoebo-9-5-eoneun-osido-saturi-bus"],
      ["jachui", "hoebo-9-5-hanil-jeongsang-andong"],
      ["jachui", "hoebo-9-5-minsokju-jeungryuju-daesang"],
      ["jachui", "hoebo-9-5-movi-mochaseobiseu"],
      ["jachui", "hoebo-9-5-sangsaeng-jiwon-wiwonhoe"],
      ["jachui", "hoebo-9-5-yeongga-sosik"],
      ["jachui", "hoebo-9-5-yeongnam-manin-so"],
      ["jachui", "jachui-munhwasang-jachui"],
      ["jachui", "sajin-2004-2009"],
      ["jachui", "sajin-2010-2014"],
      ["jachui", "sajin-jeongi-mum"],
      ["jachui", "sajin-munhwasang-mum"],
      ["jachui", "sajin-sinnyeon-mum"],
      ["jachui", "sajin-tambang-mum"],
      ["jachui", "seohwa-kim-daewon"],
      ["jachui", "seohwa-kim-hwidong"],
      ["jachui", "seohwa-kwon-hyeonsik"],
      ["jachui", "seohwa-lee-dongik"],
      ["jachui", "seohwa-shin-gyeongseon"],
      ["moim", "1977-hoechik-jejeong"],
      ["moim", "1980s-deoksu-sigi"],
      ["moim", "1998-kim-haegil-jongryo"],
      ["moim", "1998-yeongga-munhwa-2-balgan"],
      ["moim", "1dae-jeonggi-haengsa-mum"],
      ["moim", "2dae-2000-jeongi-isihyeong"],
      ["moim", "2dae-hoebo-balgan"],
      ["moim", "2dae-jeonggi-haengsa-mum"],
      ["moim", "2dae-ryu-mokgi-jongryo"],
      ["moim", "3dae-geum-changtae-chuim"],
      ["moim", "3dae-jeonggi-haengsa-mum"],
      ["moim", "4dae-2008-haeoe-tambang"],
      ["moim", "4dae-heo-dongjin-chuim"],
      ["moim", "4dae-heo-dongjin-jongryo"],
      ["moim", "4dae-jeonggi-haengsa-mum"],
      ["moim", "5dae-jeonggi-haengsa-mum"],
      ["moim", "7dae-2018-ganghwa-tambang"],
      ["moim", "7dae-2018-sinnyeon"],
      ["moim", "7dae-2018-tukgang-kim-donggi"],
      ["moim", "hoebo-8-11-jaegyeong-andong-cheyuk"],
      ["moim", "hoebo-8-11-wonro-hoewon-gandam"],
      ["moim", "hoebo-8-11-yecheon-tambang-300"],
      ["moim", "hoebo-8-12-andong-baljeon-seoul"],
      ["moim", "hoebo-8-12-andong-yugyo-23-danche"],
      ["moim", "hoebo-8-13-2024-wonro-gandam"],
      ["moim", "hoebo-8-13-jeonggi-chonghoe-yego"],
      ["moim", "hoebo-9-1-jeonggi-chonghoe-200"],
      ["moim", "hoebo-9-2-andong-jeontong-watni"],
      ["moim", "hoebo-9-2-yeongga-forum-1cha"],
      ["moim", "hoebo-9-2-yeongga-forum-2cha-9wol"],
      ["moim", "hoebo-9-3-yeongga-forum-2cha-soju"],
      ["moim", "hoebo-9-3-yeongga-forum-teukjip"],
      ["moim", "hoebo-9-4-21segi-inmun-forum"],
      ["moim", "hoebo-9-4-girayeon-yangroyeon"],
      ["moim", "hoebo-9-4-jaegyeong-songnyeon-cheyuk"],
      ["moim", "hoebo-9-4-jeonggi-chonghoe-2026"],
      ["moim", "hoebo-9-4-jeonggi-chonghoe-imomo"],
      ["moim", "hoebo-9-4-mui-san-tambang"],
      ["moim", "hoebo-9-4-watnigeo-andong-jangteo"],
      ["moim", "hoebo-9-5-1cha-isahoe"],
      ["moim", "hoebo-9-5-bundang-moim"],
      ["moim", "hoebo-9-5-hoejae-gwihyang-6"],
      ["moim", "hoebo-9-5-mui-san-tambang-ki-sang"],
      ["moim", "hoebo-9-5-wonro-gandam"],
      ["moim", "hoebo-9-5-yeongga-cheongnyeon-chulbeom"],
      ["saram", "1dae-kim-haegil"],
      ["saram", "2dae-ryu-mokgi"],
      ["saram", "3dae-geum-changtae"],
      ["saram", "4dae-heo-dongjin"],
      ["saram", "5dae-ryu-jongmuk"],
      ["saram", "6dae-kim-bonggu"],
      ["saram", "7dae-kim-gyedong"],
      ["saram", "hoebo-9-2-lee-ilyeong-gongjun"],
      ["saram", "hoebo-9-4-bak-daeseop-sinnyeonsa"],
      ["saram", "hoebo-9-4-hoewon-dongjeong"],
      ["saram", "hoebo-9-4-iy-saryong-100junyeon"],
      ["saram", "hoebo-9-4-jang-wonseok-sarangbang"],
      ["saram", "hoebo-9-4-kemu-gyeongsu-baljaeon"],
      ["saram", "hoebo-9-4-myeongye-hoewon"],
      ["saram", "hoebo-9-5-hoewon-dongjeong"],
      ["saram", "hoebo-9-5-im-daesik-munhwawon"],
      ["saram", "hoebo-9-5-kim-eun-han-cheongnyeon"],
      ["saram", "hoebo-9-5-ryu-pilho-toigye"],
      ["saram", "hoebo-9-5-singan-hwang-hyeondeuk"],
      ["saram", "myungsa-hwang-hyeontak"],
      ["saram", "myungsa-jeong-burak"],
      ["saram", "myungsa-jeong-donghoon"],
      ["saram", "myungsa-kang-boyeong"],
      ["saram", "myungsa-kang-jaewoo"],
      ["saram", "myungsa-kang-minchang"],
      ["saram", "myungsa-kim-gwangrim"],
      ["saram", "myungsa-kim-gyeheon"],
      ["saram", "myungsa-kim-gyeonghan"],
      ["saram", "myungsa-kim-hogil-myeongil"],
      ["saram", "myungsa-kim-huigon"],
      ["saram", "myungsa-kim-junggam"],
      ["saram", "myungsa-kim-wonjung"],
      ["saram", "myungsa-kwon-oeul"],
      ["saram", "myungsa-kwon-ryeonggeon"],
      ["saram", "myungsa-kwon-sangchol"],
      ["saram", "myungsa-kwon-yeongbok"],
      ["saram", "myungsa-lee-huibeom"],
      ["saram", "myungsa-lee-yongtae"],
      ["saram", "myungsa-lee-yutaek"],
      ["saram", "myungsa-oh-yeongnam"],
      ["yeongi", "1977-changrip-namgang"],
      ["yeongi", "45junyeon-insamal"],
      ["yeongi", "andong-jeongcheseong"],
      ["yeongi", "digital-archive-sijak"],
      ["yeongi", "hoechik-jeongsin"],
      ["yeongi", "ireum-byeoncheon"],
      ["yeongi", "next-50nyeon-bijeon"],
      ["yeongi", "yeongga-munhwa-1jip"],
      ["yeongi", "yeongga-munhwa-2jip"],
      ["yeongi", "yeongga-munhwasang-sijak"],
    ];
    for (const [chapter, slug] of retoned) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "tone-cleanup-2026-09-v1");
  }

  // 말투 정리 때 행을 지웠는데, 예전 내림 목록(seeded_deletions)에 남아 있어
  // 다시 시드되지 못한 글을 되살린다.
  if (!(await hasMigration(client, "restore-missing-2026-09-v1"))) {
    const blocked: [string, string][] = [
      ["jachui", "2025-chu-saejin"],
      ["jachui", "hoebo-8-11-andong-3dae-tukgu"],
      ["jachui", "hoebo-8-11-andong-dae-gukrip"],
      ["jachui", "hoebo-8-11-andong-ingu-881-jeungga"],
      ["jachui", "hoebo-8-11-andong-talchum-k-festival"],
      ["jachui", "hoebo-8-11-gyeongbuk-daegu-tonghap"],
      ["jachui", "hoebo-8-11-hoewon-dongjeong"],
      ["jachui", "hoebo-8-11-imcheonggak-bokwon"],
      ["jachui", "hoebo-8-11-kwon-jeongdal-interview"],
      ["jachui", "hoebo-8-11-lee-huibeom-bimangnok"],
      ["jachui", "hoebo-8-11-yeongga-sosik"],
      ["jachui", "hoebo-8-12-2024-bio-expo"],
      ["jachui", "hoebo-8-12-andong-cheongsonyeon-bakmulgwan"],
      ["jachui", "hoebo-8-12-andong-yeoksa-tonghap-jiwon"],
      ["jachui", "hoebo-8-12-gieophagi-andong"],
      ["jachui", "hoebo-8-12-gohyangsarang-dapryesangpum"],
      ["jachui", "hoebo-8-12-hoewon-dongjeong"],
      ["jachui", "hoebo-8-12-kwon-hangi-noblesse"],
      ["jachui", "hoebo-8-12-lee-jonghun-wonjeon"],
      ["jachui", "hoebo-8-12-yeongga-sosik"],
      ["jachui", "hoebo-8-13-2024-munhwasang-seonhaengsang"],
      ["jachui", "hoebo-8-13-andong-sanrim-kyowon"],
      ["jachui", "hoebo-8-13-chajeonnori-daetongryeong"],
      ["jachui", "hoebo-8-13-eulsa-saehae-hwiho"],
      ["jachui", "hoebo-8-13-gukrip-uidae-toron"],
      ["jachui", "hoebo-8-13-heungkuk-50nyeon"],
      ["jachui", "hoebo-8-13-hoewon-dongjeong-musical-jingyo"],
      ["jachui", "hoebo-8-13-kim-gichang-ceo"],
      ["jachui", "hoebo-8-13-park-jeonghui-dongsang"],
      ["jachui", "hoebo-8-13-tonghap-bukbu-banbal"],
      ["jachui", "hoebo-8-13-yeongga-sosik"],
      ["jachui", "hoebo-8-7-hoewon-dongjeong"],
      ["jachui", "hoebo-8-7-yeongga-sosik"],
      ["jachui", "hoebo-9-1-2025-andong-1300eok"],
      ["jachui", "hoebo-9-1-bak-daeseop-9dae"],
      ["jachui", "hoebo-9-1-beopin-jagchu"],
      ["jachui", "hoebo-9-1-kwon-seokhwan-jeontong-bogo"],
      ["jachui", "hoebo-9-1-sanbul-seongkeum"],
      ["jachui", "hoebo-9-1-seokjeon-marichigo"],
      ["jachui", "hoebo-9-1-toigye-gwihyang-chwiso"],
      ["jachui", "hoebo-9-1-yeongga-sosik"],
      ["jachui", "hoebo-9-1-yeongga-tambang-hanil-gi"],
      ["jachui", "hoebo-9-1-yeoyu-gonggan-6wi"],
      ["jachui", "hoebo-9-2-3eok-8000-jeondal"],
      ["jachui", "hoebo-9-2-andong-ingu-2nyeon"],
      ["jachui", "hoebo-9-2-buhoejang-4myeong"],
      ["jachui", "hoebo-9-2-hoewon-dongjeong"],
      ["jachui", "hoebo-9-2-lee-daehyeong-network"],
      ["jachui", "hoebo-9-2-sanbul-geukbok-hanmaeum"],
      ["jachui", "hoebo-9-2-yeongga-sosik"],
      ["jachui", "hoebo-9-3-48nyeon-beopinhwa"],
      ["jachui", "hoebo-9-3-donghoon-50nyeon"],
      ["jachui", "hoebo-9-3-gyeongbuk-buss-jiwon"],
      ["jachui", "hoebo-9-3-hoewon-jarang-kim-gwangsoo"],
      ["jachui", "hoebo-9-3-sanbul-teukbeopbeop"],
      ["jachui", "hoebo-9-3-soju-jjimdak-hanil"],
      ["jachui", "hoebo-9-3-yeongga-sosik"],
      ["jachui", "hoebo-9-3-yeongga-sosik-saechulbal"],
      ["jachui", "hoebo-9-4-2025-gohyangsarang-yeokdaechoedae"],
      ["jachui", "hoebo-9-4-6wol-seongeo"],
      ["jachui", "hoebo-9-4-andong-chunchu-gyeongbukseon"],
      ["jachui", "hoebo-9-4-andongsi-tujayuchi"],
      ["jachui", "hoebo-9-4-bak-yak-hoe-gobgogo"],
      ["jachui", "hoebo-9-4-bumamin-seohun"],
      ["jachui", "hoebo-9-4-geonguk-hunjang"],
      ["jachui", "hoebo-9-4-ktx-jungang-jeungphyeon"],
      ["jachui", "hoebo-9-4-kwon-gichang-sinjeong"],
      ["jachui", "hoebo-9-4-toigye-gwihyang-3wol"],
      ["jachui", "hoebo-9-4-tonghap-geonuiseo"],
      ["jachui", "hoebo-9-4-uidae-gukripsinseol"],
      ["jachui", "hoebo-9-4-walyeongjinryeong-geumsang"],
      ["jachui", "hoebo-9-4-yeongga-sosik"],
      ["jachui", "hoebo-9-5-6-3-seongeo-3myeong"],
      ["jachui", "hoebo-9-5-andong-hyanggyo-jeongtaeryeonggyeong"],
      ["jachui", "hoebo-9-5-eoneun-osido-saturi-bus"],
      ["jachui", "hoebo-9-5-hanil-jeongsang-andong"],
      ["jachui", "hoebo-9-5-minsokju-jeungryuju-daesang"],
      ["jachui", "hoebo-9-5-movi-mochaseobiseu"],
      ["jachui", "hoebo-9-5-sangsaeng-jiwon-wiwonhoe"],
      ["jachui", "hoebo-9-5-yeongga-sosik"],
      ["jachui", "hoebo-9-5-yeongnam-manin-so"],
      ["jachui", "jachui-munhwasang-jachui"],
      ["jachui", "sajin-2004-2009"],
      ["jachui", "sajin-2010-2014"],
      ["jachui", "sajin-jeongi-mum"],
      ["jachui", "sajin-munhwasang-mum"],
      ["jachui", "sajin-sinnyeon-mum"],
      ["jachui", "sajin-tambang-mum"],
      ["jachui", "seohwa-kim-daewon"],
      ["jachui", "seohwa-kim-hwidong"],
      ["jachui", "seohwa-kwon-hyeonsik"],
      ["jachui", "seohwa-lee-dongik"],
      ["jachui", "seohwa-shin-gyeongseon"],
      ["moim", "1977-hoechik-jejeong"],
      ["moim", "1980s-deoksu-sigi"],
      ["moim", "1998-kim-haegil-jongryo"],
      ["moim", "1998-yeongga-munhwa-2-balgan"],
      ["moim", "1dae-jeonggi-haengsa-mum"],
      ["moim", "2dae-2000-jeongi-isihyeong"],
      ["moim", "2dae-2001-sinnyeon"],
      ["moim", "2dae-hoebo-balgan"],
      ["moim", "2dae-jeonggi-haengsa-mum"],
      ["moim", "2dae-ryu-mokgi-jongryo"],
      ["moim", "3dae-geum-changtae-chuim"],
      ["moim", "3dae-jeonggi-haengsa-mum"],
      ["moim", "4dae-2008-haeoe-tambang"],
      ["moim", "4dae-heo-dongjin-chuim"],
      ["moim", "4dae-heo-dongjin-jongryo"],
      ["moim", "4dae-jeonggi-haengsa-mum"],
      ["moim", "5dae-2011-munhwasang-8"],
      ["moim", "5dae-2011-sinnyeon"],
      ["moim", "5dae-2012-munhwasang-9"],
      ["moim", "5dae-2013-munhwasang-10"],
      ["moim", "5dae-2013-sinnyeon"],
      ["moim", "5dae-2014-munhwasang-11"],
      ["moim", "5dae-jeonggi-haengsa-mum"],
      ["moim", "7dae-2018-ganghwa-tambang"],
      ["moim", "7dae-2018-sinnyeon"],
      ["moim", "7dae-2018-tukgang-kim-donggi"],
      ["moim", "hoebo-8-11-wonro-hoewon-gandam"],
      ["moim", "hoebo-8-12-andong-baljeon-seoul"],
      ["moim", "hoebo-8-12-andong-yugyo-23-danche"],
      ["moim", "hoebo-8-13-2024-wonro-gandam"],
      ["moim", "hoebo-9-2-andong-jeontong-watni"],
      ["moim", "hoebo-9-4-watnigeo-andong-jangteo"],
      ["moim", "hoebo-9-5-1cha-isahoe"],
      ["moim", "hoebo-9-5-bundang-moim"],
      ["moim", "hoebo-9-5-wonro-gandam"],
      ["moim", "hoebo-9-5-yeongga-cheongnyeon-chulbeom"],
      ["saram", "1dae-kim-haegil"],
      ["saram", "2dae-ryu-mokgi"],
      ["saram", "3dae-geum-changtae"],
      ["saram", "4dae-heo-dongjin"],
      ["saram", "5dae-ryu-jongmuk"],
      ["saram", "6dae-kim-bonggu"],
      ["saram", "7dae-kim-gyedong"],
      ["saram", "hoebo-9-2-lee-ilyeong-gongjun"],
      ["saram", "hoebo-9-4-bak-daeseop-sinnyeonsa"],
      ["saram", "hoebo-9-4-hoewon-dongjeong"],
      ["saram", "hoebo-9-4-iy-saryong-100junyeon"],
      ["saram", "hoebo-9-4-jang-wonseok-sarangbang"],
      ["saram", "hoebo-9-4-myeongye-hoewon"],
      ["saram", "hoebo-9-5-hoewon-dongjeong"],
      ["saram", "hoebo-9-5-im-daesik-munhwawon"],
      ["saram", "hoebo-9-5-kim-eun-han-cheongnyeon"],
      ["saram", "hoebo-9-5-ryu-pilho-toigye"],
      ["saram", "hoebo-9-5-singan-hwang-hyeondeuk"],
      ["saram", "myungsa-hwang-hyeontak"],
      ["saram", "myungsa-jeong-burak"],
      ["saram", "myungsa-kang-boyeong"],
      ["saram", "myungsa-kang-minchang"],
      ["saram", "myungsa-kim-gwangrim"],
      ["saram", "myungsa-kim-gyeheon"],
      ["saram", "myungsa-kim-gyeonghan"],
      ["saram", "myungsa-kim-hogil-myeongil"],
      ["saram", "myungsa-kim-huigon"],
      ["saram", "myungsa-kim-wonjung"],
      ["saram", "myungsa-kwon-oeul"],
      ["saram", "myungsa-kwon-ryeonggeon"],
      ["saram", "myungsa-kwon-sangchol"],
      ["saram", "myungsa-kwon-yeongbok"],
      ["saram", "myungsa-lee-huibeom"],
      ["saram", "myungsa-lee-yongtae"],
      ["saram", "myungsa-lee-yutaek"],
      ["yeongi", "45junyeon-insamal"],
    ];
    for (const [chapter, slug] of blocked) {
      await client.execute({
        sql: "DELETE FROM seeded_deletions WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "restore-missing-2026-09-v1");
  }

  // 2026년 이사회·운영협의회 글 — 제목과 표현을 고쳐 파일에서 다시 시드한다.
  if (!(await hasMigration(client, "hoemu-rewrite-v1"))) {
    await client.execute({
      sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
      args: ["moim", "9dae-2026-hoemu"],
    });
    await markMigration(client, "hoemu-rewrite-v1");
  }

  // 연혁 장 다시 쓰기 — 제목·날짜·문장을 고쳐 파일에서 다시 시드한다.
  if (!(await hasMigration(client, "yeongi-rewrite-v1"))) {
    const yeongiSlugs = [
      "1977-changrip-namgang",
      "2010-saedae-gyoryu",
      "2dae-hoejang-sidae",
      "45junyeon-insamal",
      "andong-jeongcheseong",
      "chang-rip-20junyeon",
      "chang-rip-40junyeon",
      "digital-50nyeonsa-2026",
      "digital-archive-sijak",
      "hoebo-buhwal-2022",
      "hoechik-gaejeong-2024",
      "hoechik-jeongsin",
      "hoejang-insa",
      "ireum-byeoncheon",
      "je49cha-chonghoe-2026",
      "next-50nyeon-bijeon",
      "sadan-beobin-2025",
      "wonro-hoeui-2025",
      "yeongga-cheongnyeon-2026",
      "yeongga-forum-chulbeom-2025",
      "yeongga-munhwa-1jip",
      "yeongga-munhwa-2jip",
      "yeongga-munhwasang-sijak",
    ];
    for (const slug of yeongiSlugs) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: ["yeongi", slug],
      });
    }
    await markMigration(client, "yeongi-rewrite-v1");
  }

  // 연혁에 회장 취임 기록을 더하고, 창립총회 글을 보강해 다시 시드한다.
  if (!(await hasMigration(client, "yeongi-hoejang-v1"))) {
    for (const slug of [
      "3dae-chuim",
      "4dae-chuim",
      "5dae-chuim",
      "6dae-chuim",
      "7dae-chuim",
      "8dae-chuim",
      "9dae-chuim",
      "1977-changrip-namgang",
    ]) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: ["yeongi", slug],
      });
    }
    await markMigration(client, "yeongi-hoejang-v1");
  }

  // 초창기 내용인데 작성일로 최신에 올라와 있던 글들 — 실제 시기로 바로잡아 다시 시드.
  if (!(await hasMigration(client, "yeongi-dates-v1"))) {
    for (const slug of ["1st-hgkim-01", "hoechik-jeongsin", "andong-jeongcheseong", "1977-changrip-namgang"]) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: ["yeongi", slug],
      });
    }
    await markMigration(client, "yeongi-dates-v1");
  }

  // 연혁 전체 검수 — 생성기 말투를 걷고 기사체·개조식으로 다시 쓴 뒤 재시드.
  if (!(await hasMigration(client, "yeongi-plain-v1"))) {
    for (const slug of [
      "1977-changrip-namgang",
      "1st-hgkim-01",
      "2010-saedae-gyoryu",
      "2dae-hoejang-sidae",
      "3dae-chuim",
      "45junyeon-insamal",
      "4dae-chuim",
      "5dae-chuim",
      "6dae-chuim",
      "7dae-chuim",
      "8dae-chuim",
      "9dae-chuim",
      "andong-jeongcheseong",
      "chang-rip-20junyeon",
      "chang-rip-40junyeon",
      "digital-50nyeonsa-2026",
      "digital-archive-sijak",
      "hoebo-buhwal-2022",
      "hoechik-gaejeong-2024",
      "hoechik-jeongsin",
      "hoejang-insa",
      "ireum-byeoncheon",
      "je49cha-chonghoe-2026",
      "next-50nyeon-bijeon",
      "sadan-beobin-2025",
      "wonro-hoeui-2025",
      "yeongga-cheongnyeon-2026",
      "yeongga-forum-chulbeom-2025",
      "yeongga-munhwa-1jip",
      "yeongga-munhwa-2jip",
      "yeongga-munhwasang-sijak",
    ]) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: ["yeongi", slug],
      });
    }
    await markMigration(client, "yeongi-plain-v1");
  }

  // 합쳐서 더 쓰지 않는 글 — 목록에 자물쇠로 남지 않도록 내린다.
  if (!(await hasMigration(client, "yeongi-2jip-takedown-v1"))) {
    await client.execute({
      sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
      args: ["yeongi", "yeongga-munhwa-2jip"],
    });
    await client.execute({
      sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES (?, ?)",
      args: ["yeongi", "yeongga-munhwa-2jip"],
    });
    await client.execute({
      sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
      args: ["saram", "myungsa-kwon-sangchol"],
    });
    await markMigration(client, "yeongi-2jip-takedown-v1");
  }

  // 8·9대 회장 인물 글 추가, 연혁 취임 글에서 연결
  if (!(await hasMigration(client, "saram-8-9dae-v1"))) {
    for (const [chapter, slug] of [
      ["yeongi", "8dae-chuim"],
      ["yeongi", "9dae-chuim"],
    ] as [string, string][]) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "saram-8-9dae-v1");
  }

  // 행사(모임) 장 전면 정리 (2026-09-30) — 생성기 말투('결·자취·단정' 등) 제거,
  // 근거 없는 인용문·조문 삭제, 시기 요약 5편은 확인된 행사만 표로 재작성.
  //   · 1998.10.24 회칙 2차 개정은 같은 날 임시총회 글로 병합 → 영구 삭제
  //   · 5dae-*-munhwasang-8~11 4편은 restore-missing-2026-09-v1 이 되살린
  //     창작 글이므로 다시 영구 삭제 (영가문화상은 격년 시상: 1회 2006.1.9 ·
  //     3회 2010.1.13 · 4회 2012.1.9 · 5회 2014.1.10)
  if (!(await hasMigration(client, "moim-plain-v1"))) {
    const purge = [
      "1998-hoechik-2cha",
      "5dae-2011-munhwasang-8",
      "5dae-2012-munhwasang-9",
      "5dae-2013-munhwasang-10",
      "5dae-2014-munhwasang-11",
    ];
    for (const slug of purge) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: ["moim", slug],
      });
      await client.execute({
        sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES (?, ?)",
        args: ["moim", slug],
      });
    }
    // 다시 심을 글 — seeded_deletions 에 남은 항목을 먼저 지워야 재시딩된다
    const rewritten: [string, string][] = [
      ["jachui", "sajin-2010-2014"],
      ["jachui", "sajin-munhwasang-mum"],
      ["moim", "1977-1980-namgang-gieok"],
      ["moim", "1977-changrip-chongdae"],
      ["moim", "1977-hoechik-jejeong"],
      ["moim", "1978-jeongi-chongdae"],
      ["moim", "1980-jeongi-sinnyeon"],
      ["moim", "1980s-deoksu-sigi"],
      ["moim", "1982-yeongga-munhwa-1-balgan"],
      ["moim", "1983-hoechik-1cha"],
      ["moim", "1998-imsi-chongdae"],
      ["moim", "1998-kim-haegil-jongryo"],
      ["moim", "1998-yeongga-munhwa-2-balgan"],
      ["moim", "1dae-jeonggi-haengsa-mum"],
      ["moim", "2024-jeonggi-chonghoe"],
      ["moim", "2dae-2000-jeongi-isihyeong"],
      ["moim", "2dae-hoebo-balgan"],
      ["moim", "2dae-jeonggi-haengsa-mum"],
      ["moim", "2dae-ryu-mokgi-chuim"],
      ["moim", "2dae-ryu-mokgi-jongryo"],
      ["moim", "3dae-2003-chukha-4myeong"],
      ["moim", "3dae-2004-kwon-oeul-chukha"],
      ["moim", "3dae-2004-tambang-yeongwol"],
      ["moim", "3dae-2005-sinnyeon-kimhuigon"],
      ["moim", "3dae-2005-tambang-pungki"],
      ["moim", "3dae-2006-munhwasang-1"],
      ["moim", "3dae-2006-tambang-hadong"],
      ["moim", "3dae-geum-changtae-chuim"],
      ["moim", "3dae-geum-changtae-jongryo"],
      ["moim", "3dae-jeonggi-haengsa-mum"],
      ["moim", "4dae-2007-engineer-3myeong-chukha"],
      ["moim", "4dae-2007-tambang-bundan"],
      ["moim", "4dae-2008-5myeong-uiwon-chukha"],
      ["moim", "4dae-2008-haeoe-tambang"],
      ["moim", "4dae-2008-sinnyeon"],
      ["moim", "4dae-2009-hoechik-3cha"],
      ["moim", "4dae-2010-sinnyeon"],
      ["moim", "4dae-heo-dongjin-chuim"],
      ["moim", "4dae-heo-dongjin-jongryo"],
      ["moim", "4dae-jeonggi-haengsa-mum"],
      ["moim", "5dae-2011-hoechik-4cha"],
      ["moim", "5dae-2011-hoechik-5cha"],
      ["moim", "5dae-2011-sinnyeon"],
      ["moim", "5dae-2011-tukgang-bak-seil"],
      ["moim", "5dae-2011-tukgang-bak-seok-mu"],
      ["moim", "5dae-2012-gukhoe-uiwon-chukha"],
      ["moim", "5dae-2012-haeoe-seosan"],
      ["moim", "5dae-2013-haeoe-jeongju"],
      ["moim", "5dae-2014-haeoe-jiangnan"],
      ["moim", "5dae-2014-sinnyeon-munhwasang-5"],
      ["moim", "5dae-2014-yeoncheon-tambang"],
      ["moim", "5dae-jeonggi-haengsa-mum"],
      ["moim", "5dae-ryu-jongmuk-chuim"],
      ["moim", "5dae-ryu-jongmuk-jongryo"],
      ["moim", "6dae-2015-haeoe-jungkyung"],
      ["moim", "6dae-2015-tambang-cheongryeongpo"],
      ["moim", "6dae-2015-tukgang-jeong-bu-rak"],
      ["moim", "6dae-2016-gwaesan-tambang"],
      ["moim", "6dae-2016-haeoe-laos"],
      ["moim", "6dae-kim-bonggu-jongryo"],
      ["moim", "7dae-2017-haeoe-danang"],
      ["moim", "7dae-2017-jeongseon-tambang"],
      ["moim", "7dae-2017-sinnyeon-chuim"],
      ["moim", "7dae-2018-ganghwa-tambang"],
      ["moim", "7dae-2018-kim-hwidong-sajinjeonsihoe"],
      ["moim", "7dae-2018-sinnyeon"],
      ["moim", "7dae-2018-tukgang-kim-donggi"],
      ["moim", "9dae-2025-hoemu"],
      ["moim", "hoebo-8-11-jaegyeong-andong-cheyuk"],
      ["moim", "hoebo-8-11-yecheon-tambang-300"],
      ["moim", "hoebo-8-12-andong-baljeon-seoul"],
      ["moim", "hoebo-8-12-andong-yugyo-23-danche"],
      ["moim", "hoebo-8-13-2024-wonro-gandam"],
      ["moim", "hoebo-8-13-jeonggi-chonghoe-yego"],
      ["moim", "hoebo-9-1-jeonggi-chonghoe-200"],
      ["moim", "hoebo-9-2-andong-jeontong-watni"],
      ["moim", "hoebo-9-2-yeongga-forum-1cha"],
      ["moim", "hoebo-9-2-yeongga-forum-2cha-9wol"],
      ["moim", "hoebo-9-3-yeongga-forum-2cha-soju"],
      ["moim", "hoebo-9-3-yeongga-forum-teukjip"],
      ["moim", "hoebo-9-4-jeonggi-chonghoe-imomo"],
      ["moim", "hoebo-9-4-mui-san-tambang"],
      ["moim", "hoebo-9-5-mui-san-tambang-ki-sang"],
      ["moim", "hoebo-9-5-yeongga-cheongnyeon-chulbeom"],
      ["saram", "5dae-ryu-jongmuk"],
    ];
    for (const [chapter, slug] of rewritten) {
      await client.execute({
        sql: "DELETE FROM seeded_deletions WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "moim-plain-v1");
  }

  // 회보 전재 글 제목 교정 — 9-4호 정기총회 이모저모 제목, 9-1호 머리기사 오타
  if (!(await hasMigration(client, "moim-title-fix-v1"))) {
    for (const slug of [
      "hoebo-9-4-jeonggi-chonghoe-imomo",
      "hoebo-9-1-jeonggi-chonghoe-200",
    ]) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: ["moim", slug],
      });
    }
    await markMigration(client, "moim-title-fix-v1");
  }

  // 무이산 해외문화탐방 3편 병합 — 9-4호 예고 · 9-5호 7면 글은 9-5호 1면
  // 통합 글(hoebo-9-5-mui-san-bonghang)에 내용이 모두 들어가 영구 삭제.
  // 통합 글 제목에서 '[기획특집]' 계열 문구를 걷고 간결하게 정리.
  if (!(await hasMigration(client, "moim-muisan-merge-v1"))) {
    for (const slug of ["hoebo-9-4-mui-san-tambang", "hoebo-9-5-mui-san-tambang-ki-sang"]) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: ["moim", slug],
      });
      await client.execute({
        sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES (?, ?)",
        args: ["moim", slug],
      });
    }
    await client.execute({
      sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
      args: ["moim", "hoebo-9-5-mui-san-bonghang"],
    });
    await markMigration(client, "moim-muisan-merge-v1");
  }

  // 행사 장 2차 정리 (2026-09-30) — 데이터 중심·개조식 재정리
  //   · 탐방 글에 백과사전·여행 기사에서 옮겨온 설명이 본문 대부분이던 9편을
  //     영가회 기록(일시·참가·일정·후원·출처)만 남기고 개조식으로 축약
  //   · "다녀갔을 가능성이 큰 일정" 같은 추측 문장, 평가·해석 문장 삭제
  //   · 제목·부제의 '자리/모습' 남용 정리
  if (!(await hasMigration(client, "moim-data-only-v1"))) {
    const touched: [string, string][] = [
      ["moim", "2000-gaeul-jeonggimoim"],
      ["moim", "2024-imsi-chonghoe"],
      ["moim", "2dae-1999-3jang-chukha"],
      ["moim", "2dae-1999-hyangwoo-jeonggi"],
      ["moim", "2dae-1999-imsi-chongdae"],
      ["moim", "2dae-2000-jeongi-isihyeong"],
      ["moim", "2dae-2001-sinnyeon"],
      ["moim", "3dae-2004-kwon-oeul-chukha"],
      ["moim", "3dae-2004-tambang-yeongwol"],
      ["moim", "3dae-2005-sinnyeon-kimhuigon"],
      ["moim", "3dae-2005-tambang-pungki"],
      ["moim", "3dae-2006-munhwasang-1"],
      ["moim", "3dae-2006-tambang-hadong"],
      ["moim", "4dae-2007-tambang-bundan"],
      ["moim", "4dae-2008-5myeong-uiwon-chukha"],
      ["moim", "4dae-2008-haeoe-tambang"],
      ["moim", "4dae-2008-sinnyeon"],
      ["moim", "4dae-2010-sinnyeon"],
      ["moim", "5dae-2011-sinnyeon"],
      ["moim", "5dae-2011-tukgang-bak-seok-mu"],
      ["moim", "5dae-2012-haeoe-seosan"],
      ["moim", "5dae-2012-sinnyeon-munhwasang-4"],
      ["moim", "5dae-2013-haeoe-jeongju"],
      ["moim", "5dae-2014-gwon-yeongjin-chukha"],
      ["moim", "5dae-2014-haeoe-jiangnan"],
      ["moim", "5dae-2014-yeoncheon-tambang"],
      ["moim", "5dae-ryu-jongmuk-jongryo"],
      ["moim", "6dae-2015-haeoe-jungkyung"],
      ["moim", "6dae-2015-sinnyeon"],
      ["moim", "6dae-2015-tambang-cheongryeongpo"],
      ["moim", "6dae-2015-tukgang-jeong-bu-rak"],
      ["moim", "6dae-2016-gwaesan-tambang"],
      ["moim", "6dae-2016-haeoe-laos"],
      ["moim", "6dae-2017-tukgang-dokdo-kim-byeongryeol"],
      ["moim", "6dae-kim-bonggu-jongryo"],
      ["moim", "7dae-2017-haeoe-danang"],
      ["moim", "7dae-2017-jeongseon-tambang"],
      ["moim", "7dae-2017-tukgang-kwon-wono"],
      ["moim", "7dae-2018-ganghwa-tambang"],
      ["moim", "7dae-2018-kim-hwidong-sajinjeonsihoe"],
      ["moim", "7dae-2018-sinnyeon"],
      ["moim", "9dae-2025-forum-1"],
      ["moim", "9dae-2025-forum-3-wonro-6cha"],
      ["moim", "9dae-2026-forum-5"],
      ["moim", "9dae-2026-hoemu"],
      ["moim", "9dae-2026-sangsaeng-wiwonhoe"],
      ["moim", "9dae-2026-sinnyeon-chonghoe-49"],
      ["moim", "hoebo-8-11-jaegyeong-andong-cheyuk"],
      ["moim", "hoebo-8-12-andong-yugyo-23-danche"],
      ["moim", "hoebo-8-13-jeonggi-chonghoe-yego"],
      ["moim", "hoebo-9-4-girayeon-yangroyeon"],
      ["moim", "hoebo-9-4-jeonggi-chonghoe-imomo"],
      ["moim", "sinnyeon-haerye"],
    ];
    for (const [chapter, slug] of touched) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "moim-data-only-v1");
  }

  // 인물(saram) 장을 기고(geul) 로 합침 (2026-09-30)
  // 인물 평전 59편을 기고 장으로 옮기고, 옛 주소는 next.config.ts 에서 넘긴다.
  if (!(await hasMigration(client, "merge-saram-into-geul-v1"))) {
    // 같은 슬러그가 기고에 이미 있으면 뒤에 -inmul 을 붙여 충돌을 피한다
    await client.execute(`
      UPDATE articles SET slug = slug || '-inmul'
      WHERE chapter = 'saram'
        AND slug IN (SELECT slug FROM articles WHERE chapter = 'geul')
    `);
    await client.execute(
      "UPDATE articles SET chapter = 'geul' WHERE chapter = 'saram'",
    );
    await client.execute(`
      UPDATE OR IGNORE seeded_deletions SET chapter = 'geul' WHERE chapter = 'saram'
    `);
    await client.execute("DELETE FROM seeded_deletions WHERE chapter = 'saram'");
    await client.execute("DELETE FROM chapter_meta WHERE chapter_slug = 'saram'");
    await markMigration(client, "merge-saram-into-geul-v1");
  }

  // 40년사 원문 대조로 창립 기록 바로잡음 (2026-09-30)
  //   · 창립총회: 1977.3.26 18:00 종로구 견지동 덕수빌딩 지하 1층 연회장, 61명
  //     (그동안 "3.25 인사동 다실 남강, 7명" 으로 잘못 적혀 있었다)
  //   · 남강은 다실이 아니라 조계사 뒤·인사동의 한정식집이며 창립 준비 모임 장소
  //   · 덕수빌딩은 창립총회 결의로 초창기부터 쓴 사무실 (1980년 이전이 아님)
  //   · 출범 당시 이름은 영가상록회(永嘉常綠會)
  //   · 2014 강남 탐방 4.17~21 남경 포함, 2008 해외탐방 5.1 산동성,
  //     박석무 특강 2011.1.7 로 날짜 확정
  if (!(await hasMigration(client, "moim-40nyeonsa-fact-v1"))) {
    const touched: [string, string][] = [
      ["moim", "1977-1980-namgang-gieok"],
      ["moim", "1977-changrip-chongdae"],
      ["moim", "1977-hoechik-jejeong"],
      ["moim", "1980-jeongi-sinnyeon"],
      ["moim", "1980s-deoksu-sigi"],
      ["moim", "1dae-jeonggi-haengsa-mum"],
      ["moim", "4dae-2008-haeoe-tambang"],
      ["moim", "5dae-2011-tukgang-bak-seok-mu"],
      ["moim", "5dae-2014-haeoe-jiangnan"],
      ["yeongi", "1977-changrip-namgang"],
    ];
    for (const [chapter, slug] of touched) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "moim-40nyeonsa-fact-v1");
  }

  // 40년사 원문 전수 대조 2차 (2026-09-30) — 확인된 사실 오류를 바로잡음
  //   · 2003.4.15 축하연 인명: 김원중·이재범·권령건 → 김원·이희범·권영건,
  //     장소도 소피텔 앰배서더가 아니라 엠버서더호텔 (40년사 106~107쪽)
  //   · 1999.10.21 김호진·김경한 축하 → 김호진 노동부 장관·이유택 송파구청장
  //     (40년사 81~82쪽). 약력·일화도 김경한이 아니라 김호진의 것
  //   · 2000 정기총회: 6.2 조선호텔 72명 → 1.27 엠버서더호텔 103명 (77쪽).
  //     6.2 조선호텔 79명은 권오을 의원 당선 축하 조찬회로 따로 세움
  //   · 하동 탐방 5.15 → 4.15 (125쪽) · 서산 탐방 10.13 → 10.18 (202쪽)
  //   · 라오스 탐방 일자 확정 2016.10.31~11.4 (274쪽)
  //   · 첫 해외탐방은 2008년이 아니라 2007년 11월 베트남 (134쪽)
  //   · 이재범·김원중은 이희범·김원의 오독이라 영구 삭제
  if (!(await hasMigration(client, "moim-40nyeonsa-fact-v2"))) {
    for (const slug of ["myungsa-lee-jaebeom", "myungsa-kim-wonjung"]) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: ["geul", slug],
      });
      await client.execute({
        sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES (?, ?)",
        args: ["geul", slug],
      });
    }
    const touched: [string, string][] = [
      ["geul", "3dae-geum-changtae"],
      ["geul", "myungsa-kim-gwangrim"],
      ["geul", "myungsa-kim-won"],
      ["geul", "myungsa-kwon-ryeonggeon"],
      ["geul", "myungsa-lee-huibeom"],
      ["jachui", "sajin-2000-2003"],
      ["moim", "2000-gaeul-jeonggimoim"],
      ["moim", "2dae-1999-3jang-chukha"],
      ["moim", "2dae-2000-jeongi-isihyeong"],
      ["moim", "2dae-2000-kwon-oeul-chukha"],
      ["moim", "3dae-2003-chukha-4myeong"],
      ["moim", "3dae-2006-tambang-hadong"],
      ["moim", "4dae-heo-dongjin-jongryo"],
      ["moim", "4dae-jeonggi-haengsa-mum"],
      ["moim", "5dae-2012-haeoe-seosan"],
      ["moim", "6dae-2016-haeoe-laos"],
      ["moim", "7dae-2018-kim-hwidong-sajinjeonsihoe"],
    ];
    for (const [chapter, slug] of touched) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "moim-40nyeonsa-fact-v2");
  }

  // 기고 장 40년사 대조 (2026-09-30) — 인물 글 인명 오류와 회고문 전재 오류
  //   · 권영조 대명대 총장 → 권영우 세명대학교 총장 (62쪽)
  //   · 오영남 / 국악인 5명 → 오경의 / 국악인 9명 (62쪽)
  //   · 정동훈 → 정동호 안동시장 (62쪽)
  //   · 김중감 → 김종갑 하이닉스 사장, 함께 축하받은 이는 이희범이 아니라
  //     이희재 안동대학교 총장 (136·139~140쪽)
  //   · 김계헌 정림회 멤버 → 김계현 창립회원, 커피숍에서 맞은 이는 총무
  //     권화섭 (363쪽)
  //   · 류종묵 회고문 〈안동모임에서 만났던 사람들〉 전재를 362~365쪽 원문과
  //     다시 맞춤 (이회대→이희대, 대화선→태화루, 박걸리→막걸리 등 다수)
  if (!(await hasMigration(client, "geul-40nyeonsa-fact-v1"))) {
    const touched: [string, string][] = [
      ["geul", "geul-andong-saramdeul"],
      ["geul", "myungsa-jeong-donghoon"],
      ["geul", "myungsa-kim-gyeheon"],
      ["geul", "myungsa-kim-junggam"],
      ["geul", "myungsa-kwon-yeongjo"],
      ["geul", "myungsa-oh-yeongnam"],
    ];
    for (const [chapter, slug] of touched) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "geul-40nyeonsa-fact-v1");
  }

  // 창작 기고문 5편 영구 삭제 (2026-09-30)
  // 40년사 545쪽 전체를 OCR 해 대조한 결과, 아래 글들은 첫 문장부터 책 어디에도
  // 없고 밝혀 둔 쪽수에는 전혀 다른 내용이 실려 있다. 실존 회원(작고한 초대회장
  // 김해길 포함)의 이름을 붙인 창작 수필이라 내린다.
  if (!(await hasMigration(client, "geul-purge-fabricated-v1"))) {
    const purge = [
      "geul-andong-gil-leeyangsuk",
      "geul-cheot-chamsuk-kimhaegilh",
      "geul-hoebi-ryuheok-in",
      "geul-yeongssi-sohwa-choiminsik",
      "geul-sonju-giong-parkjunghee",
    ];
    for (const slug of purge) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: ["geul", slug],
      });
      await client.execute({
        sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES (?, ?)",
        args: ["geul", slug],
      });
    }
    const touched: [string, string][] = [
      ["geul", "geul-nameun-mal-gangminchang"],
    ];
    for (const [chapter, slug] of touched) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "geul-purge-fabricated-v1");
  }

  // 40년사 제3편 목차(325쪽) 대조 마무리 (2026-09-30)
  // 회원 기고문 23편·회원 서화 5편이 목차와 쪽수까지 모두 맞는 것을 확인했다.
  // 김희곤 교수 직함의 "(추정)" 표시를 223~224쪽 약력으로 확정했다.
  if (!(await hasMigration(client, "geul-toc-check-v1"))) {
    const touched: [string, string][] = [
      ["geul", "myungsa-kim-huigon"],
    ];
    for (const [chapter, slug] of touched) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "geul-toc-check-v1");
  }

  // 창립 준비 모임 기록 복원 (2026-09-30)
  // 1976년 9~12월 준비 모임 일정은 장원석 창립회원의 기록(40년사 329~331쪽)에
  // 남아 있다. 앞서 근거 없는 서술로 보고 지웠으나 원문에 있는 사실이므로
  // 되살리고, 김명년 창립회원의 다른 회고(30~32쪽)를 나란히 붙였다.
  // 회 이름은 3차 모임(1976.12.10)에서 '영가상록회'로 정해졌다(331쪽).
  if (!(await hasMigration(client, "changrip-record-v1"))) {
    const touched: [string, string][] = [
      ["moim", "1977-changrip-chongdae"],
      ["moim", "1977-1980-namgang-gieok"],
      ["moim", "1980s-deoksu-sigi"],
      ["yeongi", "1977-changrip-namgang"],
      ["yeongi", "ireum-byeoncheon"],
    ];
    for (const [chapter, slug] of touched) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "changrip-record-v1");
  }

  // 출처 없는 글 전수 점검 — 1차 (2026-09-30)
  // 인물 평전 3편과 영가문화상 연혁에서 40년사 원문과 어긋나는 사실을 고쳤다.
  //  - 김해길 1대 회장의 아우는 '김명일'이 아니라 '김영길' 한동대 총장(346쪽).
  //    슬러그를 바꾸고 옛 주소는 next.config.ts 에서 넘긴다.
  //  - 권상철: '안동진흥대학교 이사장' → 안양공업전문대 설립·이사장(348쪽),
  //    안동향우회 초대 회장은 1968/1969년이 아니라 1989년(364쪽).
  //  - 이용태: 지어낸 서술을 빼고 62~64·323쪽 기록으로 다시 썼다.
  //  - 영가문화상: 제정 취지문은 2005.11.15(109쪽), 첫 시상은 2006.1.9.
  //    2004년 제1회·11회 연속 시상은 근거가 없다(533~536쪽).
  //  - 지어낸 인용문(금창태 회장·수상자 발언)을 걷어냈다.
  if (!(await hasMigration(client, "sourceless-audit-v1"))) {
    await client.execute({
      sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
      args: ["geul", "myungsa-kim-hogil-myeongil"],
    });
    await client.execute({
      sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES (?, ?)",
      args: ["geul", "myungsa-kim-hogil-myeongil"],
    });
    const touched: [string, string][] = [
      ["geul", "myungsa-kwon-sangchol"],
      ["geul", "myungsa-lee-yongtae"],
      ["geul", "3dae-geum-changtae"],
      ["geul", "9dae-bak-daeseop"],
      ["jachui", "sajin-munhwasang-mum"],
      ["jachui", "hoebo-9-1-bak-daeseop-9dae"],
      ["yeongi", "yeongga-munhwasang-sijak"],
    ];
    for (const [chapter, slug] of touched) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "sourceless-audit-v1");
  }

  // 출처 없는 글 전수 점검 — 2차 (2026-09-30)
  //  - '1977.3.25 인사동 남강 다실에 일곱 사람' 은 40년사 어디에도 없다.
  //    창립총회는 1977.3.26 종로 견지동 덕수빌딩 지하 1층 연회장, 61명(27~29쪽).
  //  - 2024년 회칙 개정 글은 실은 2021.9.30 서면 임시총회의 전면개정(회보 8-1호).
  //    슬러그를 2021-imsi-chonghoe 로 옮기고 연혁 쪽 중복 글은 내린다.
  //  - 45주년 인사말은 출처가 없고 사실 오류가 있어 내린다.
  //  - 아카이브 인사말은 회장 명의로 지어낸 글이라 편집실 안내로 바꾼다.
  //  - 사진 모음 12편은 실린 사진이 없는데 지어낸 묘사와 틀린 문화상 회차가
  //    들어 있어, 확인된 사실만 남긴 안내문으로 다시 썼다.
  //  - 영가문화 제1집의 제호 《그단새 다섯 해》는 40년사에 없어 뺐고,
  //    제2집 제호는 《그 단새 스무해가》가 맞다(43쪽).
  if (!(await hasMigration(client, "sourceless-audit-v2"))) {
    const purge: [string, string][] = [
      ["moim", "2024-imsi-chonghoe"],
      ["yeongi", "45junyeon-insamal"],
      ["yeongi", "hoechik-gaejeong-2024"],
    ];
    for (const [chapter, slug] of purge) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
      await client.execute({
        sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES (?, ?)",
        args: [chapter, slug],
      });
    }
    const touched: [string, string][] = [
      ["geul", "geul-ingtae-yangchanseok"],
      ["geul", "geul-nameun-mal-gangminchang"],
      ["geul", "hoejang-yeonbo"],
      ["jachui", "2025-chu-saejin"],
      ["jachui", "sajin-1970s"],
      ["jachui", "sajin-1980s"],
      ["jachui", "sajin-1990s"],
      ["jachui", "sajin-2000-2003"],
      ["jachui", "sajin-2004-2009"],
      ["jachui", "sajin-2010-2014"],
      ["jachui", "sajin-2015-2017"],
      ["jachui", "sajin-2018-"],
      ["jachui", "sajin-jeongi-mum"],
      ["jachui", "sajin-sinnyeon-mum"],
      ["jachui", "sajin-tambang-mum"],
      ["moim", "1982-yeongga-munhwa-1-balgan"],
      ["moim", "1998-kim-haegil-jongryo"],
      ["moim", "1998-yeongga-munhwa-2-balgan"],
      ["moim", "2021-imsi-chonghoe"],
      ["moim", "9dae-2025-forum-3-wonro-6cha"],
      ["moim", "9dae-2025-sanbul-seonggeum"],
      ["moim", "9dae-2026-forum-4-wonro-7cha"],
      ["moim", "9dae-2026-forum-5"],
      ["moim", "9dae-2026-forum-6"],
      ["yeongi", "1977-changrip-namgang"],
      ["yeongi", "1st-hgkim-01"],
      ["yeongi", "3dae-chuim"],
      ["yeongi", "4dae-chuim"],
      ["yeongi", "5dae-chuim"],
      ["yeongi", "6dae-chuim"],
      ["yeongi", "9dae-chuim"],
      ["yeongi", "andong-jeongcheseong"],
      ["yeongi", "chang-rip-20junyeon"],
      ["yeongi", "chang-rip-40junyeon"],
      ["yeongi", "hoechik-jeongsin"],
      ["yeongi", "hoejang-insa"],
      ["yeongi", "je49cha-chonghoe-2026"],
      ["yeongi", "next-50nyeon-bijeon"],
      ["yeongi", "sadan-beobin-2025"],
      ["yeongi", "wonro-hoeui-2025"],
      ["yeongi", "yeongga-cheongnyeon-2026"],
      ["yeongi", "yeongga-forum-chulbeom-2025"],
      ["yeongi", "yeongga-munhwa-1jip"],
      ["yeongi", "yeongga-munhwa-2jip"],
    ];
    for (const [chapter, slug] of touched) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "sourceless-audit-v2");
  }

  // 출처 없는 글 전수 점검 — 3차 (2026-09-30)
  // 인용부호를 달았지만 40년사·회보 어디에도 없는 '인용문' 9건을 걷어냈다.
  // 회원 서화 5편은 415~419쪽을 다시 읽어 약력과 작품 이름을 바로잡았다.
  //  - 신경선: '군대청 부이사관' → 관세청, '김홍신미술축전' → 통일미술축전
  //  - 김대원: 미술대학 → 예술대학, 〈만흥정〉 → 〈만휴정〉
  //  - 권헌식: 〈사람을 展〉 → 〈사람꽃〉, 〈서울 오늘을 짝다〉 → 〈서울 오늘을 찍다〉
  //  - 김휘동 글에 걸려 있던 김희곤(다른 사람) 링크 제거
  if (!(await hasMigration(client, "sourceless-audit-v3"))) {
    const touched: [string, string][] = [
      ["geul", "2dae-ryu-mokgi"],
      ["geul", "4dae-heo-dongjin"],
      ["geul", "geul-yangtaek-eumtaek"],
      ["geul", "hoebo-8-8-kim-yeongsik-kwon-yeongsik-interview"],
      ["geul", "myungsa-hwang-hyeontak"],
      ["geul", "myungsa-kwon-ryeonggeon"],
      ["geul", "myungsa-kwon-yeongbok"],
      ["hyang", "yeongga-hyang-uimi"],
      ["jachui", "sajin-1970s"],
      ["jachui", "sajin-1980s"],
      ["jachui", "sajin-1990s"],
      ["jachui", "sajin-2000-2003"],
      ["jachui", "sajin-2004-2009"],
      ["jachui", "sajin-2010-2014"],
      ["jachui", "sajin-2015-2017"],
      ["jachui", "sajin-2018-"],
      ["jachui", "sajin-jeongi-mum"],
      ["jachui", "sajin-sinnyeon-mum"],
      ["jachui", "sajin-tambang-mum"],
      ["jachui", "seohwa-kim-daewon"],
      ["jachui", "seohwa-kim-hwidong"],
      ["jachui", "seohwa-kwon-hyeonsik"],
      ["jachui", "seohwa-lee-dongik"],
      ["jachui", "seohwa-shin-gyeongseon"],
      ["moim", "2024-jeonggi-chonghoe"],
    ];
    for (const [chapter, slug] of touched) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "sourceless-audit-v3");
  }

  // 기고·향·자취 검수 — 창립 기록 재대조 (2026-09-30)
  // 40년사 27~32쪽·325쪽·329~331쪽을 고해상도로 다시 읽어 바로잡았다.
  //  - 1대 김해길 글의 '1977.10.26 정립총회', '1968년 10월 류복기 추천',
  //    깨진 창립회원 이름(학기홍/김명선/김지락/권홍열/윤정근/이은승 등)과
  //    읽을 수 없는 한자 명단을 원문대로 고치거나 뺐다.
  //  - 30~32쪽 기록의 필자는 김명년이 아니라 장원석이다. 같은 사람이
  //    29~32쪽과 329~331쪽에 날짜가 다른 두 기록을 남겼다.
  //  - 회 이름 '영가회'를 제안한 사람은 이상두 회원(331쪽).
  //  - 원로 참석 기억의 '1977년 8월 26일 창립총회'는 3월 26일.
  if (!(await hasMigration(client, "geul-hyang-jachui-audit-v1"))) {
    const touched: [string, string][] = [
      ["geul", "1dae-kim-haegil"],
      ["geul", "hoejang-yeonbo"],
      ["geul", "myungsa-lee-yongtae"],
      ["geul", "wonro-chamsuk-gieok"],
      ["moim", "1977-1980-namgang-gieok"],
      ["moim", "1977-changrip-chongdae"],
      ["yeongi", "1977-changrip-namgang"],
    ];
    for (const [chapter, slug] of touched) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "geul-hyang-jachui-audit-v1");
  }

  // 기고·향 검수 — 지어낸 기고문과 잘못된 쪽수 (2026-09-30)
  //  - 〈역사를 바꾼, 안동의 향기〉(임낙윤)는 404~407쪽 원문과 한 구절도
  //    겹치지 않는 창작이었다. 원문을 다시 읽어 그대로 옮겼다.
  //  - 같은 글이 향 장에도 중복돼 있어 기고 장으로 모으고 옛 주소는 넘긴다.
  //  - 하회마을·독립운동·음식 글의 '40년사 246/254/262쪽'은 그 쪽에 없는
  //    내용이다. 편집실 개관임을 밝히고 실제 쪽수를 안내로 바꿨다.
  //  - 고창전투는 936년이 아니라 고려 태조 13년(930년)이다(423~424쪽).
  //  - 영가문화상 첫 수상은 안동문화지킴이(2006), 하회별신굿탈놀이보존회는
  //    제2회(2008).
  //  - 안동시 상징물과 영가(永嘉) 이름 유래를 432~433·424쪽 원문으로 다시 씀.
  if (!(await hasMigration(client, "geul-hyang-audit-v2"))) {
    const purge: [string, string][] = [
      ["hyang", "andong-im-nak-yun-sison"],
    ];
    for (const [chapter, slug] of purge) {
      await client.execute({ sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?", args: [chapter, slug] });
      await client.execute({ sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES (?, ?)", args: [chapter, slug] });
    }
    const touched: [string, string][] = [
      ["geul", "geul-andong-hyanggi"],
      ["geul", "myungsa-jeong-burak"],
      ["hyang", "andong-dongnip-undong"],
      ["hyang", "andong-eumsik-munhwa"],
      ["hyang", "andong-iran"],
      ["hyang", "andong-sangjingmul"],
      ["hyang", "andong-taesamyo-hyanggyo"],
      ["hyang", "hahoe-maeul-yusan"],
      ["hyang", "yeongga-hyang-uimi"],
    ];
    for (const [chapter, slug] of touched) {
      await client.execute({ sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?", args: [chapter, slug] });
    }
    await markMigration(client, "geul-hyang-audit-v2");
  }

  // 기고 검수 3 — 회원 기고문 원문 복원 (2026-09-30)
  // 40년사 327~344·399~414쪽을 고해상도로 다시 읽어, 회원 이름을 달고
  // 나갔지만 원문과 겹치지 않던 글들을 지면 그대로 다시 썼다.
  //  - 김희곤 〈안동독립운동의 특성〉 — 첫째~여덟째 항목이 통째로 빠져 있었다
  //  - 김휘동 〈한국정신문화의 수도 안동의 브랜드 가치는?〉 — 3대 수도론,
  //    930년 고창전투, 2010년 국가브랜드 1위 등 구체 내용이 모두 빠져 있었다
  //  - 강민창 〈남기고 싶은 말〉 — 1972년 모임 이름은 '永嘉회담'이 아니라
  //    永嘉常綠會. 초창기 10명 명단과 건강 십계명을 되살렸다
  //  - 장원석 〈孕胎·出産·幼兒期〉 — 준비 모임 참석자와 결의 내용,
  //    1998년 류목기 인계 경위를 329~334쪽 그대로 옮겼다
  //  - 김만연 2008년 산동성 탐방기 — 쪽수를 341~344에서 339~344로 바로잡고
  //    날짜별 원문으로 다시 썼다
  //  - 김우석·임낙윤의 시는 두 단 편집을 잘못 읽어 뜻이 달라져 있었다
  //  - 재경 안동 9개교 동창회 참여 학교 명단을 539쪽 원문으로 교체
  if (!(await hasMigration(client, "geul-gigo-restore-v1"))) {
    const touched: [string, string][] = [
      ["geul", "geul-2008-haeoe-tambang"],
      ["geul", "geul-andong-brand"],
      ["geul", "geul-bam-gongbang"],
      ["geul", "geul-dongnipundong"],
      ["geul", "geul-geunariomyeon"],
      ["geul", "geul-ingtae-yangchanseok"],
      ["geul", "geul-nameun-mal-gangminchang"],
      ["geul", "myungsa-kang-minchang"],
      ["jachui", "jachui-ipsoe-gyujong"],
      ["jachui", "jachui-jaegyeong-chinseon-cheugyuk"],
      ["yeongi", "1977-changrip-namgang"],
    ];
    for (const [chapter, slug] of touched) {
      await client.execute({ sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?", args: [chapter, slug] });
    }
    await markMigration(client, "geul-gigo-restore-v1");
  }

  // 향 검수 — 문화재 안내를 원문으로 (2026-09-30)
  // 40년사 제4편(441~452쪽)을 고해상도로 다시 읽어 바로잡았다.
  //  - 전탑 글이 운흥동 오층전탑(보물56)과 조탑동 오층전탑(보물57)을 뒤섞고
  //    법흥사지 칠층전탑의 높이 17m·기단폭 7.5m를 빠뜨렸다. 복원 연도도 1969년.
  //  - 예안향교는 공자 등 한·중 성현 봉향, 27위 봉안은 안동향교다(444~445쪽).
  //  - 안동시민헌장 첫 문장은 '문화와 전통'이며 '永嘉의 얼'이라는 말은 없다(451쪽).
  //  - 용계 은행나무 설명의 '권태사 신도비'는 원문에 없다. 송암 선생이
  //    은행계를 조직해 보호했고, 임하댐 때 15m 상식공사를 했다(446~447쪽).
  //  - 독립유공자 수는 책 안에서 265·326·339·356명으로 서로 다르다.
  if (!(await hasMigration(client, "hyang-audit-v1"))) {
    const touched: [string, string][] = [
      ["hyang", "andong-bakmulgwan"],
      ["hyang", "andong-dosan-seowon"],
      ["hyang", "andong-heonjang"],
      ["hyang", "andong-jayeon-myeongseung"],
      ["hyang", "andong-jeontap-seokbul"],
      ["hyang", "andong-taesamyo-hyanggyo"],
      ["hyang", "hahoe-maeul-yusan"],
      ["hyang", "yeongga-hyang-uimi"],
      ["yeongi", "andong-jeongcheseong"],
      ["yeongi", "next-50nyeon-bijeon"],
    ];
    for (const [chapter, slug] of touched) {
      await client.execute({ sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?", args: [chapter, slug] });
    }
    await markMigration(client, "hyang-audit-v1");
  }

  // 자취 검수 — 부록 규정을 원문으로 (2026-09-30)
  //  - 입회 안내의 주소가 '명도빌라 아이비 타워'로 잘못 적혀 있었다.
  //    원문은 반도보라 아이비 타워(523쪽).
  //  - 탈퇴 규정 6개 항과 경조사 규정 3개 항을 526쪽 원문으로 실었다.
  //  - 영가문화상 운영 규정은 7조가 아니라 18조다(529~530쪽).
  //  - 제1회 수상 단체 대표는 김재태가 아니라 김재해(533쪽). → 2026-11-14 임재해로 바로잡음: 533쪽이 오기, 125쪽·66쪽은 임재해.
  //  - 한국예술문화단체'총연맹' → 총연합회(535쪽).
  //  - 임청각을 세운 이는 이증의 셋째 아들 형조좌랑 이명(443~444쪽).
  if (!(await hasMigration(client, "jachui-audit-v1"))) {
    const touched: [string, string][] = [
      ["hyang", "andong-imcheonggak-haksang"],
      ["jachui", "jachui-ipsoe-gyujong"],
      ["jachui", "jachui-munhwasang-gyujong"],
      ["jachui", "jachui-munhwasang-jachui"],
      ["jachui", "sajin-munhwasang-mum"],
      ["yeongi", "yeongga-munhwasang-sijak"],
    ];
    for (const [chapter, slug] of touched) {
      await client.execute({ sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?", args: [chapter, slug] });
    }
    await markMigration(client, "jachui-audit-v1");
  }

  // 편집기를 거치며 본문 구조가 사라진 글 되살리기 (2026-09-30)
  // 편집 화면이 마크다운 본문을 그대로 TipTap 에 넣던 때, 그 글을 열어
  // 저장하면 줄바꿈이 모두 사라진 채 <p> 하나로 눌려 저장됐다. 그 글들을
  // 지워 파일에서 다시 시드되게 한다. 그때 올린 사진은 파일에 옮겨 담았다.
  if (!(await hasMigration(client, "flattened-body-restore-v1"))) {
    const touched: [string, string][] = [
      ["yeongi", "3dae-chuim"],
      ["moim", "3dae-geum-changtae-chuim"],
      ["geul", "myungsa-lee-yutaek"],
    ];
    for (const [chapter, slug] of touched) {
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: [chapter, slug],
      });
    }
    await markMigration(client, "flattened-body-restore-v1");
  }

  // 영가문화상 연도 바로잡기와 류목기 회장 임기 마무리 글 (2026-11-13)
  // 세 편이 영가문화상을 '2003년 제정, 2004~2014년 11회'로 적고 있었다.
  // 40년사 108~110쪽·533~536쪽은 2005.11.15 취지문, 2006~2016년 격년 6회다.
  // 〈임기 마무리〉 글의 '재임 기간의 주요 기록' 네 줄은 출처 쪽(54~57쪽)에
  // 없는 내용이라 원문대로 다시 썼다. 시더를 다시 돌리지 않고 세 편만 덮어쓴다.
  if (!(await hasMigration(client, "munhwasang-year-fix-v1"))) {
    await refreshArticlesFromFiles(client, [
      ["yeongi", "andong-jeongcheseong"],
      ["yeongi", "next-50nyeon-bijeon"],
      ["moim", "2dae-ryu-mokgi-jongryo"],
    ]);
    await markMigration(client, "munhwasang-year-fix-v1");
  }

  // 九 영가문화상 장을 더하고, 2대 회장기 글의 지어낸 대목을 걷어 낸다 (2026-11-13)
  // - 〈아카이브를 열며〉〈디지털 50년사〉: '여덟 개 장' → '아홉 개 장'
  // - 〈2대 회장기 주요 행사〉: '회비 결산 공개', '1999년 봄 가족 동반 모임'은
  //   40년사 27~99쪽 어디에도 없다. 회보 발행은 61·62·74·83쪽에 있어 근거를 달았다.
  // - 〈2대 회장기 회보 발간〉: '실린 내용'과 '보관본은 사무국에' 를 빼고 회의 기록으로.
  // - 〈1983 회칙 1차 개정〉: '손질한 내용' 세 줄은 근거가 없다. 60쪽 부칙만 남긴다.
  if (!(await hasMigration(client, "awards-chapter-2dae-fix-v1"))) {
    await refreshArticlesFromFiles(client, [
      ["yeongi", "hoejang-insa"],
      ["yeongi", "digital-50nyeonsa-2026"],
      ["moim", "2dae-jeonggi-haengsa-mum"],
      ["moim", "2dae-hoebo-balgan"],
      ["moim", "1983-hoechik-1cha"],
    ]);
    await markMigration(client, "awards-chapter-2dae-fix-v1");
  }

  // 자리표시 글 10편과 거기서 이어진 글 원문 대조 (2026-11-13)
  // '보관본을 확인해 보완합니다' 류 문장이 든 행사 장 글을 40년사 27~310쪽 OCR 과
  // 현행 회칙(2025.7.1) 머리의 개정 이력에 대조했다. 지어낸 대목을 빼고, 비워 두었던
  // 날짜·인원·개정 내용을 책에서 채웠다.
  // - 회칙 제정·3·4·5차: 4차는 회비 조항 이사회 위임(188쪽), 5차는 원로 연령 75세(184쪽)
  // - '4대 회장기 안동 답방 정례화', '5대부터 박약회 인성교육 후원' 은 근거 없음.
  //   박약회 기여는 류종묵 회장 개인의 일(181쪽). 40년사의 안동 방문은 1999.6 한 번(66쪽).
  // - 〈5대 회장 임기 마무리〉의 인용문은 출처 쪽에 없는 창작이라 뺐다.
  // 태그도 파일대로 맞춘다(refreshArticlesFromFiles).
  if (!(await hasMigration(client, "placeholder-articles-audit-v1"))) {
    await refreshArticlesFromFiles(client, [
      ["moim", "1977-hoechik-jejeong"],
      ["moim", "1998-imsi-chongdae"],
      ["moim", "1998-kim-haegil-jongryo"],
      ["moim", "1998-yeongga-munhwa-2-balgan"],
      ["moim", "4dae-2009-hoechik-3cha"],
      ["moim", "4dae-jeonggi-haengsa-mum"],
      ["moim", "5dae-2011-hoechik-4cha"],
      ["moim", "5dae-2011-hoechik-5cha"],
      ["moim", "5dae-2014-yeoncheon-tambang"],
      ["moim", "5dae-jeonggi-haengsa-mum"],
      ["moim", "5dae-ryu-jongmuk-jongryo"],
      ["moim", "7dae-2017-haeoe-danang"],
      ["yeongi", "andong-jeongcheseong"],
      ["yeongi", "hoechik-jeongsin"],
      ["yeongi", "next-50nyeon-bijeon"],
    ]);
    await markMigration(client, "placeholder-articles-audit-v1");
  }

  // 운영에서 빠져 있던 행사 장 4편 되살리기 (2026-11-13)
  // moim-plain-v1(2026-09-30)의 '다시 넣기' 목록에 있던 글인데 운영 DB 에 다시 들어오지
  // 않아 404 였고, 다른 글 10곳의 링크가 깨져 있었다. 영구 삭제(purge) 목록에는 없다.
  // 오늘 원문대로 고친 내용으로 넣는다. 사용자 확인을 받고 되살림.
  if (!(await hasMigration(client, "restore-4-moim-articles-v1"))) {
    await restoreArticlesFromFiles(client, [
      ["moim", "4dae-2009-hoechik-3cha"],
      ["moim", "5dae-2011-hoechik-4cha"],
      ["moim", "5dae-2011-hoechik-5cha"],
      ["moim", "5dae-ryu-jongmuk-jongryo"],
    ]);
    await markMigration(client, "restore-4-moim-articles-v1");
  }

  // 표지 권두언 슬라이드 제목을 두 줄로 (2026-11-14)
  // 집무실에서 '친목도모 상부상조 후진양성 고향발전' 한 줄로 넣은 제목이 큰 글자에 밀려
  // 네 줄로 꺾였다. 표어 두 개씩 끊어 두 줄로 둔다. 같은 제목일 때만 바꾼다.
  if (!(await hasMigration(client, "slide-title-two-lines-v1"))) {
    await client.execute({
      sql: `UPDATE slides SET title = ?
            WHERE TRIM(REPLACE(REPLACE(REPLACE(title, char(13), ''), char(10), ' '), '  ', ' ')) = ?`,
      args: ["친목도모 상부상조\n후진양성 고향발전", "친목도모 상부상조 후진양성 고향발전"],
    });
    await markMigration(client, "slide-title-two-lines-v1");
  }

  // 영가문화상 제1회 수상 단체 대표 이름 — 김재해 → 임재해 (2026-11-14)
  // 40년사 533쪽 부록 표가 '김재해'로 잘못 찍혀 있었고 그대로 옮겨 적었다.
  // 125쪽 기사 '안동문화지킴이(대표 임재해)', 66쪽 '임재해 안동대학 교수'.
  if (!(await hasMigration(client, "munhwasang-1-name-fix-v1"))) {
    await refreshArticlesFromFiles(client, [
      ["geul", "3dae-geum-changtae"],
      ["jachui", "sajin-munhwasang-mum"],
      ["jachui", "jachui-munhwasang-jachui"],
      ["jachui", "hoebo-8-3-yeongga-munhwasang-chuchun"],
      ["yeongi", "yeongga-munhwasang-sijak"],
    ]);
    await markMigration(client, "munhwasang-1-name-fix-v1");
  }

  // 연혁 장을 영가회 연혁(2026년 11월 정리본)대로 (2026-11-15)
  //  - 태동 Ⅰ·Ⅱ 두 편을 새로 넣고, 창립총회·1~9대 회장·회보 발간 재개 글을 정리본 13항목대로 다시 썼다.
  //  - 회장 임기: 6대 2015.1.1~2017.5.26, 7대 2017.5.27~2020.6, 8대 2020.6~2025.2.5, 9대 2025.2.6~.
  //    (회보 8-1호·9-1호는 7대 2017~2021, 8대 2021~2024 로 적었다 — 연보에 엇갈림을 남김)
  //  - 8대 글 날짜는 자리표시(2021-01-01)에서 공식 취임한 2021.9.30 임시총회로.
  if (!(await hasMigration(client, "yeonhyeok-2026-11-v1"))) {
    await restoreArticlesFromFiles(client, [
      ["yeongi", "taedong-1-1976"],
      ["yeongi", "taedong-2-1976"],
    ]);
    await refreshArticlesFromFiles(client, [
      ["yeongi", "ireum-byeoncheon"],
      ["yeongi", "1977-changrip-namgang"],
      ["yeongi", "1st-hgkim-01"],
      ["yeongi", "2dae-hoejang-sidae"],
      ["yeongi", "3dae-chuim"],
      ["yeongi", "4dae-chuim"],
      ["yeongi", "5dae-chuim"],
      ["yeongi", "6dae-chuim"],
      ["yeongi", "7dae-chuim"],
      ["yeongi", "8dae-chuim"],
      ["yeongi", "9dae-chuim"],
      ["yeongi", "hoebo-buhwal-2022"],
      ["yeongi", "yeongga-munhwa-1jip"],
      ["yeongi", "2010-saedae-gyoryu"],
      ["geul", "hoejang-yeonbo"],
      ["geul", "6dae-kim-bonggu"],
      ["geul", "7dae-kim-gyedong"],
      ["geul", "8dae-mun-sangbu"],
      ["geul", "hoebo-8-7-kim-huigu-yeoseong-gasanjeom"],
      ["jachui", "sajin-2015-2017"],
    ]);
    await client.execute({
      sql: "UPDATE articles SET date = ? WHERE chapter = ? AND slug = ?",
      args: ["2021-09-30", "yeongi", "8dae-chuim"],
    });
    await markMigration(client, "yeonhyeok-2026-11-v1");
  }

  // 연혁 장 2차 (2026-11-15) — v1 은 정리본을 편집실이 다듬고 날짜 몇 곳을 고쳐 실었다.
  // 사용자 요청: 판단 없이 정리본 그대로. 13편 본문을 정리본 원문 그대로 다시 싣고,
  // v1 에서 함께 고쳤던 연혁 밖의 글(연보·인물 글 등)은 v1 이전으로 되돌린다.
  if (!(await hasMigration(client, "yeonhyeok-2026-11-verbatim-v2"))) {
    await refreshArticlesFromFiles(client, [
      ["yeongi", "taedong-1-1976"],
      ["yeongi", "taedong-2-1976"],
      ["yeongi", "1977-changrip-namgang"],
      ["yeongi", "1st-hgkim-01"],
      ["yeongi", "2dae-hoejang-sidae"],
      ["yeongi", "3dae-chuim"],
      ["yeongi", "4dae-chuim"],
      ["yeongi", "5dae-chuim"],
      ["yeongi", "6dae-chuim"],
      ["yeongi", "7dae-chuim"],
      ["yeongi", "8dae-chuim"],
      ["yeongi", "hoebo-buhwal-2022"],
      ["yeongi", "9dae-chuim"],
      ["yeongi", "ireum-byeoncheon"],
      ["yeongi", "yeongga-munhwa-1jip"],
      ["yeongi", "2010-saedae-gyoryu"],
      ["geul", "hoejang-yeonbo"],
      ["geul", "6dae-kim-bonggu"],
      ["geul", "7dae-kim-gyedong"],
      ["geul", "8dae-mun-sangbu"],
      ["geul", "hoebo-8-7-kim-huigu-yeoseong-gasanjeom"],
      ["jachui", "sajin-2015-2017"],
    ]);
    await markMigration(client, "yeonhyeok-2026-11-verbatim-v2");
  }

  // 연혁 3차 (2026-11-15) — 역대 회장 연보·인물 글 제목의 재임 기간을 연혁 수정 요청대로 맞춘다.
  // (2대 1998~2002, 6대 2014~2017, 7대 2017~2020, 8대 2020~2025)
  if (!(await hasMigration(client, "yeonhyeok-2026-11-terms-v3"))) {
    await refreshArticlesFromFiles(client, [
      ["geul", "hoejang-yeonbo"],
      ["geul", "2dae-ryu-mokgi"],
      ["geul", "6dae-kim-bonggu"],
      ["geul", "8dae-mun-sangbu"],
      ["geul", "7dae-kim-gyedong"],
      ["geul", "hoebo-8-7-kim-huigu-yeoseong-gasanjeom"],
      ["jachui", "sajin-2015-2017"],
      ["jachui", "sajin-1990s"],
      ["jachui", "hoebo-8-8-ryu-mokki-pungsan-interview"],
      ["yeongi", "2010-saedae-gyoryu"],
    ]);
    await markMigration(client, "yeonhyeok-2026-11-terms-v3");
  }

  // 회장 인사말 (2026-11-16) — 편집실 안내문이 실려 있던 자리를 박대섭 회장의
  // 《영가회보》 9-1호 위임인사·9-4호 신년사를 바탕으로 엮은 인사말로 바꾼다.
  // refreshArticlesFromFiles 는 author 를 건드리지 않으므로 따로 맞춘다.
  if (!(await hasMigration(client, "greeting-2026-11-v1"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "hoejang-insa"]]);
    await client.execute({
      sql: "UPDATE articles SET author = ? WHERE chapter = ? AND slug = ?",
      args: ["회장 박대섭", "yeongi", "hoejang-insa"],
    });
    await markMigration(client, "greeting-2026-11-v1");
  }

  // 예천 문화탐방 (2026-11-16) — 집무실에서 제목에 적어 둔 수정 요청대로 제목을 바꾸고,
  // 《영가회보》 8-11호 6면 원문과 사진 7장으로 다시 옮긴다. ("300여명"은 지면상 "30여명")
  if (!(await hasMigration(client, "yecheon-tambang-8-11-v1"))) {
    await refreshArticlesFromFiles(client, [["moim", "hoebo-8-11-yecheon-tambang-300"]]);
    await client.execute({
      sql: "UPDATE articles SET cover = ? WHERE chapter = ? AND slug = ?",
      args: ["/archive-photos/hoebo/8-11/p06-1.webp", "moim", "hoebo-8-11-yecheon-tambang-300"],
    });
    await markMigration(client, "yecheon-tambang-8-11-v1");
  }

  // 회장 인사말 끝의 편집실 출처 주를 지운다 (2026-11-16 요청).
  if (!(await hasMigration(client, "greeting-2026-11-v2-no-note"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "hoejang-insa"]]);
    await markMigration(client, "greeting-2026-11-v2-no-note");
  }

  // 자료실 자료 날짜 (2026-11-16) — 제목에 연도만 있거나 날짜가 없는 자료에
  // 확인된 날짜를 넣는다. 근거: 첨부 파일 이름, 아카이브 행사 기록, 영가회보 9-1·9-4호.
  // 운영 DB 의 글 번호와 제목이 둘 다 맞을 때만 고친다.
  if (!(await hasMigration(client, "board-doc-date-v1"))) {
    const DOC_DATES: [number, string, string][] = [
      [1, "역대회장 간담회 자료", "2026-06-30"], // 1차 25.11.22 · 2차 26.6.30 자료
      [2, "2026년 영가회 수첩 자료", "2026-01-01"], // 수첩 판권 2026.1.1
      [3, "25년 산불성금", "2025-04"], // 9-4호 7면: 지난해 4월 안동시에 전달
      [4, "류종묵의장 26년 정기총회 축사", "2026-01-07"],
      [5, "제5회 영가포럼 책자", "2026-06-24"],
      [6, "26년 정기총회 자료집", "2026-01-07"],
      [7, "24년도(1217) 이사회 자료", "2024-12-17"],
      [8, "2025 1차운영회의", "2025-02-07"], // 9-1호 2면: 2월7일 운영협의회
      [11, "2025년 영가회 정기총회", "2025-02-07"],
      [16, "2024년 정기총회", "2024-01-19"],
      [17, "2025년 영가회 정기총회", "2025-02-07"],
      [19, "2026년 신년인사", "2026-01-07"],
      [20, "2026년 정기총회 자료집", "2026-01-07"],
      [22, "2026년 1차 이사회", "2026-03-04"],
      [26, "제1회 영가포럼", "2025-06-18"],
      [27, "제2회 영가안동발전포럼", "2025-09-10"],
      [28, "제3회 6차 영가원로회원간담회", "2025-10-15"],
      [29, "제4회 7차 원로회원 간담회", "2026-04-15"],
      [30, "제5회 영가포럼(신입회원환영)", "2026-06-24"],
      [32, "영가회 비영리법인 설립허가증 등", "2025-08"], // 9-4호 신년사: 작년 8월 설립 신고
    ];
    for (const [id, title, date] of DOC_DATES) {
      await client.execute({
        sql: "UPDATE posts SET doc_date = ? WHERE id = ? AND title = ? AND doc_date IS NULL",
        args: [date, id, title],
      });
    }
    await markMigration(client, "board-doc-date-v1");
  }

  // 김경한 회원 (2026-11-16) — '전 법무부차장'은 잘못. 회원수첩·회보 8-5호대로
  // 법무부 장관으로 다시 쓰고, 2008 축하회 글의 1999년 노사정위원장 서술(김호진의 일)을 뺀다.
  if (!(await hasMigration(client, "kim-gyeonghan-minister-v1"))) {
    await refreshArticlesFromFiles(client, [
      ["geul", "myungsa-kim-gyeonghan"],
      ["moim", "4dae-2008-5myeong-uiwon-chukha"],
    ]);
    await markMigration(client, "kim-gyeonghan-minister-v1");
  }

  // 자료실 자료 날짜 2차 (2026-11-16) — 1차는 제목을 그대로 비교했는데, 맥에서 올린
  // 자료는 제목이 자모로 풀린(NFD) 채 저장돼 절반이 맞지 않았다. 제목을 NFC 로
  // 맞춰 비교하고, 제목 자체도 NFC 로 고쳐 저장한다.
  if (!(await hasMigration(client, "board-doc-date-v2-nfc"))) {
    const DOC_DATES: Record<number, [string, string]> = {
      1: ["역대회장 간담회 자료", "2026-06-30"],
      2: ["2026년 영가회 수첩 자료", "2026-01-01"],
      3: ["25년 산불성금", "2025-04"],
      4: ["류종묵의장 26년 정기총회 축사", "2026-01-07"],
      5: ["제5회 영가포럼 책자", "2026-06-24"],
      6: ["26년 정기총회 자료집", "2026-01-07"],
      7: ["24년도(1217) 이사회 자료", "2024-12-17"],
      8: ["2025 1차운영회의", "2025-02-07"],
      11: ["2025년 영가회 정기총회", "2025-02-07"],
      16: ["2024년 정기총회", "2024-01-19"],
      17: ["2025년 영가회 정기총회", "2025-02-07"],
      19: ["2026년 신년인사", "2026-01-07"],
      20: ["2026년 정기총회 자료집", "2026-01-07"],
      22: ["2026년 1차 이사회", "2026-03-04"],
      26: ["제1회 영가포럼", "2025-06-18"],
      27: ["제2회 영가안동발전포럼", "2025-09-10"],
      28: ["제3회 6차 영가원로회원간담회", "2025-10-15"],
      29: ["제4회 7차 원로회원 간담회", "2026-04-15"],
      30: ["제5회 영가포럼(신입회원환영)", "2026-06-24"],
      32: ["영가회 비영리법인 설립허가증 등", "2025-08"],
    };
    const res = await client.execute("SELECT id, title, doc_date FROM posts");
    for (const r of res.rows) {
      const id = Number(r.id);
      const raw = String(r.title);
      const nfc = raw.normalize("NFC");
      const want = DOC_DATES[id];
      const setDate = want && want[0] === nfc && r.doc_date == null ? want[1] : null;
      if (nfc !== raw || setDate) {
        await client.execute({
          sql: "UPDATE posts SET title = ?, doc_date = COALESCE(?, doc_date) WHERE id = ?",
          args: [nfc, setDate, id],
        });
      }
    }
    await markMigration(client, "board-doc-date-v2-nfc");
  }

  // 날짜 형식 바로잡기 (2026-11-16) — 따옴표 없는 날짜가 "Tue Oct 21 2025 …" 로
  // 들어가 목록 맨 위로 올라가던 글(자취 2편·인사말)을 YYYY-MM-DD 로 고친다.
  if (!(await hasMigration(client, "article-dates-iso-v1"))) {
    const bad = await client.execute(
      "SELECT id, date FROM articles WHERE date NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'"
    );
    for (const r of bad.rows) {
      const iso = toIsoDate(String(r.date));
      if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
        await client.execute({ sql: "UPDATE articles SET date = ? WHERE id = ?", args: [iso, Number(r.id)] });
      }
    }
    await markMigration(client, "article-dates-iso-v1");
  }

  // 행사 장 회장기 순서 (2026-11-16) — 회장기 〈주요 행사〉 묶음 글이 취임 글과 같은
  // 날짜(회장기 첫날)라 회장기 맨 아래에 놓였다. 최근 글이 위로 오도록 회장기
  // 마지막 날로 옮기고(목록에 날짜는 숨김), 집무실 제목에 적어 둔 위치 요청 문구를 걷는다.
  if (!(await hasMigration(client, "era-summary-order-v1"))) {
    const ERA_END: [string, string][] = [
      ["1dae-jeonggi-haengsa-mum", "1998-10-23"],
      ["2dae-jeonggi-haengsa-mum", "2002-12-31"],
      ["3dae-jeonggi-haengsa-mum", "2006-12-31"],
      ["4dae-jeonggi-haengsa-mum", "2010-12-31"],
      ["5dae-jeonggi-haengsa-mum", "2014-12-31"],
    ];
    for (const [slug, date] of ERA_END) {
      await client.execute({
        sql: "UPDATE articles SET date = ? WHERE chapter = 'moim' AND slug = ?",
        args: [date, slug],
      });
    }
    const CLEAN: [string, string][] = [
      ["3dae-geum-changtae-chuim", "금창태 3대 회장 취임(2003.1.15)"],
      ["3dae-jeonggi-haengsa-mum", "3대 금창태 회장 마무리(2003~2006)"],
    ];
    for (const [slug, title] of CLEAN) {
      const cur = await client.execute({
        sql: "SELECT title FROM articles WHERE chapter = 'moim' AND slug = ?",
        args: [slug],
      });
      const t = cur.rows[0] ? String(cur.rows[0].title).normalize("NFC") : "";
      if (t.includes("주시길")) {
        await client.execute({
          sql: "UPDATE articles SET title = ? WHERE chapter = 'moim' AND slug = ?",
          args: [title, slug],
        });
      }
    }
    await markMigration(client, "era-summary-order-v1");
  }

  // 이유택 〈영가회 40주년에 부쳐〉 (2026-11-16) — 2026-09-30 에 파일을 40년사
  // 353~355쪽 원문으로 바꿨으나 운영 DB 에 반영되지 않아 옛 인물 소개 제목이 남아 있었다.
  if (!(await hasMigration(client, "lee-yutaek-gigo-v1"))) {
    await refreshArticlesFromFiles(client, [["geul", "myungsa-lee-yutaek"]]);
    await client.execute({
      sql: "UPDATE articles SET date = '2018-03-01', author = '이유택' WHERE chapter = 'geul' AND slug = 'myungsa-lee-yutaek'",
      args: [],
    });
    await markMigration(client, "lee-yutaek-gigo-v1");
  }

  // 〈영가회 40주년에 부쳐〉 중복본 내림 (2026-11-16 사용자 요청) — 같은 글을 스캔
  // 오독("다항상 이의 외요들을" 등)째 옮긴 5월판. 원문판은 geul/myungsa-lee-yutaek.
  if (!(await hasMigration(client, "takedown-40junyeon-dup-v1"))) {
    await client.execute({
      sql: "DELETE FROM articles WHERE chapter = 'geul' AND slug = 'geul-40junyeon-bucheo'",
      args: [],
    });
    await client.execute({
      sql: "INSERT OR IGNORE INTO seeded_deletions (chapter, slug) VALUES ('geul', 'geul-40junyeon-bucheo')",
      args: [],
    });
    await markMigration(client, "takedown-40junyeon-dup-v1");
  }

  // 영상 — 류지원 종합 TV 에 올린 제목·설명으로 행사 날짜·장소·제목을 정리 (2026-11-16).
  // 올린 순서가 아니라 행사 순(최근 위)으로 놓고, 같은 행사 안에서는 1부·2부 순.
  // position 은 같은 행사 안의 순서로 쓴다. video_id 로 맞추며, 없는 영상은 건너뛴다.
  if (!(await hasMigration(client, "videos-event-date-v1"))) {
    const V: [string, string, number, string, string, string | null][] = [
      ["2-lxDH4_YiI", "2026-10-16", 1, "2026.10.16 · 국방컨벤션", "제7회 영가포럼 · 8차 원로회원 간담회 — 1부", "사단법인 영가회. 오찬은 권원오 의장, 작은 음악회 비용은 박병찬 회원이 후원했습니다."],
      ["eo14HhO62Ds", "2026-09-10", 1, "2026.9.10 · 국회의원회관 제1소회의실", "제6회 영가포럼 — 1부", "영가회 · 안동시 · 한국정신문화재단. 주제는 안동의 고려문화 재조명과 미래 전략 모색입니다."],
      ["Zq7D93CC-Ds", "2026-06-24", 1, "2026.6.24 · 국방컨벤션", "제5회 영가포럼 · 신입회원 환영회", "2026년 6월 24일(수) 오후 6시."],
      ["E6logQi1LMM", "2026-06-24", 2, "2026.6.24 · 국방컨벤션", "제5회 영가포럼 — 특강", "권인소 박사 〈AI 기술 도전과 한계〉, 최민석 대표 〈AI 기반의 모빌리티 솔루션 VVOM〉, 김동진 대표 〈차이나 스피드, 대한민국이 그리는 미래의 길〉."],
      ["ocg3J8mVJJ8", "2026-04-15", 1, "2026.4.15 · 국방컨벤션", "제4회 영가포럼 · 7차 원로회원 간담회 — 1부", "영가회 회장 박대섭, 원로회 의장 류종묵."],
      ["1BlsNeElLeg", "2026-04-15", 2, "2026.4.15 · 국방컨벤션", "제4회 영가포럼 · 7차 원로회원 간담회 — 2부 명사강연", "김동진 제이엠로보틱스 대표 〈AI 기반 예측형 헬스케어〉, 김경식 ㈜골드로만 대표이사 〈절세를 위한 소규모 투자 — 금(金)은 銀테크〉."],
      ["KbjV5PqX5vY", "2026-04-15", 3, "2026.4.15 · 국방컨벤션", "류종묵 원로회의 의장 감사패 전달", "5년 동안 원로회 의장을 맡아 온 류종묵 회장께 감사패를 전했습니다. 류 의장은 이 자리에서 영가회 발전기금 기탁 뜻을 밝혔습니다."],
      ["SxbgR_kBmkg", "2026-03-19", 1, "2026.3.19~22 · 중국 샤먼 · 무이산", "해외문화탐방 — 중국 샤먼 · 무이산", "3박 4일. 인천공항을 떠나 샤먼에 도착한 뒤 고속열차로 무이산으로 이동했습니다."],
      ["oMtD-l8ao64", "2026-01-07", 1, "2026.1.7 · 국방컨벤션", "2026년 신년회 · 제49차 정기총회", "영가회(회장 박대섭)."],
      ["Xi1gevMQZ6c", "2026-01-07", 3, "2026.1.7 · 국방컨벤션", "2026년 신년회 · 제49차 정기총회 — 3부 특강 · 작은 음악회 · 만찬", null],
      ["K6GW2Fn6QR4", "2025-10-15", 1, "2025.10.15 · 군인공제회관 3층", "제3회 영가포럼 · 6차 원로회원 간담회 — 1부", "사단법인 영가회(회장 박대섭). 김경한 전 법무부 장관이 후원했습니다."],
      ["uBkZPHtIAns", "2025-10-15", 2, "2025.10.15 · 군인공제회관 3층", "제3회 영가포럼 · 6차 원로회원 간담회 — 2부 강연", "김명돌 세무사 — 광교세무법인 대표 · 여행작가 · 시인."],
      ["Lf7cOyKYr_4", "2025-09-10", 1, "2025.9.10 · 국회의원회관", "제2회 영가포럼 — 1부", "주제: 안동의 미래전략과 문화자원의 세계화 — 미래 2050 발전전략과 문화자산의 세계화. 영가회 · 안동시 · 한국정신문화재단."],
      ["6plWKpKfbtg", "2025-09-10", 2, "2025.9.10 · 국회의원회관", "제2회 영가포럼 — 2부 주제발표", "안동의 미래전략과 문화자원의 세계화 — 미래 2050 발전전략과 문화자산의 세계화."],
      ["yRuxelPcPBc", "2025-06-18", 1, "2025.6.18 · 군인공제회관", "제1회 영가포럼 · 신입회원 환영회", "영가회 원로회(의장 류종묵) · 영가회(회장 박대섭)."],
      ["IhEF8s7TnlM", "2025-06-18", 2, "2025.6.18 · 군인공제회관", "제1회 영가포럼 · 신입회원 환영회 — 박광주 부회장 〈자동차 판매왕 신화〉", null],
      ["e28TVZ9LgPI", "2025-02-07", 2, "2025.2.7 · 리베라호텔", "2025년 정기총회 · 회장 이취임식 — 2부 이용태 박약회 회장 특강 〈100세 시대의 건강〉", "2025년 2월 7일 오후 5시. 박대섭 제9대 회장 취임사가 유튜브 영상 설명에 실려 있습니다."],
      ["T1N4mlOWpuE", "2025-02-07", 9, "2025.2.7 · 리베라호텔", "2025년 정기총회 — 사진으로 보는 이모저모", null],
    ];
    for (const [vid, date, part, kicker, title, desc] of V) {
      await client.execute({
        sql: `UPDATE videos SET event_date = ?, position = ?, kicker = ?, title = ?,
                description = COALESCE(?, description)
              WHERE video_id = ?`,
        args: [date, part, kicker, title, desc, vid],
      });
    }
    await markMigration(client, "videos-event-date-v1");
  }

  // 영상 33편 추가 (2026-11-16 사용자 요청) — 류지원 종합 TV 채널에서 찾은, 사이트에
  // 없던 영가회 영상. 제목·설명은 유튜브 글에서, 행사 날짜는 제목의 일시에서.
  // 이미 같은 video_id 가 있으면 넣지 않는다.
  if (!(await hasMigration(client, "videos-add-ryujiwon-v1"))) {
    const NEW: [string, string, number, string, string, string | null][] = [
      ["V2n_DjB2Vkc", "2026-10-16", 2, "2026.10.16 · 국방컨벤션", "제7회 영가포럼 · 8차 원로회원 간담회 — 2부 명사강연 · 작은 음악회", "김원 서울시립대학교 명예교수 〈미국의 실버타운 이야기〉, 포드림공연단 작은 음악회."],
      ["bKZf8DhCkwo", "2026-09-10", 2, "2026.9.10 · 국회의원회관 제1소회의실", "제6회 영가포럼 — 2부", null],
      ["TsuDxmPPof0", "2026-03-19", 2, "2026.3.19~22 · 중국 샤먼 · 무이산", "해외문화탐방 — 무이산 가는 열차에서 (라이브)", null],
      ["GIbpC6tWSaw", "2026-03-19", 3, "2026.3.19~22 · 중국 샤먼 · 무이산", "해외문화탐방 — 무이산 설명", null],
      ["RzAbOHaDdH8", "2026-03-19", 4, "2026.3.19~22 · 중국 샤먼 · 무이산", "해외문화탐방 — 무이산 가는 버스 안에서", null],
      ["PROn0hkjR7I", "2026-03-19", 5, "2026.3.19~22 · 중국 샤먼 · 무이산", "해외문화탐방 — 무이산 구곡계 뗏목", null],
      ["CDLmmKZsLBc", "2026-03-19", 6, "2026.3.19~22 · 중국 샤먼 · 무이산", "해외문화탐방 — 뗏목 2팀", null],
      ["ZfJ7EKhknVM", "2025-09-10", 3, "2025.9.10 · 국회의원회관", "제2회 영가포럼 — 3부 패널토의", "좌장 김정호 경북대 명예교수. 안동문화자원의 세계화 전략 — 안동소주를 중심으로. 김세원 한국문화관광연구원 원장, 유철균 경북연구원장, 김윤근 안동소주협회 사무국장 등."],
      ["unV4r-EqHcg", "2025-06-18", 3, "2025.6.18 · 군인공제회관", "제1회 영가포럼 · 신입회원 환영회 — 기조연설 김언종 한국고전번역원장 〈人多 安東〉", null],
      ["T2_t-XC1FTY", "2025-06-18", 4, "2025.6.18 · 군인공제회관", "제1회 영가포럼 · 신입회원 환영회 — 강의국 한국도슨트협회 회장 〈현대 미술작품의 해석과 감상〉", null],
      ["bbp1QjwRSU0", "2025-04-23", 1, "2025.4.23 · 군인공제회관", "2025년 원로회원 전반기 오찬간담회", "오찬은 안동병원 강보영 이사장이 후원했습니다."],
      ["tfpAdD1XF7Q", "2025-04-23", 2, "2025.4.23 · 군인공제회관", "2025년 원로회원 전반기 오찬간담회 — 사진", null],
      ["_eHp_oT4fjc", "2025-02-07", 3, "2025.2.7 · 리베라호텔", "2025년 정기총회 · 회장 이취임식 — 2부 이용태 박약회 회장 특강 〈100세 시대의 건강〉 (다른 편집본)", null],
      ["W96QMCOl_9c", "2025-02-07", 4, "2025.2.7 · 리베라호텔", "2025년 정기총회 — 3부 만찬", null],
      ["h-5YmaDKzw8", "2024-01-19", 1, "2024.1.19 · 리베라호텔", "2024년 정기총회 — 식전 이모저모", null],
      ["aec0S1WVI-0", "2024-01-19", 2, "2024.1.19 · 리베라호텔", "2024년 정기총회 — 1부 본식", "영가회(회장 문상부)."],
      ["Q-o07Plfp3s", "2024-01-19", 3, "2024.1.19 · 리베라호텔", "2024년 정기총회 — 특강 김희곤 대한민국임시정부기념관장 〈안동인의 독립운동에서 찾는 현대 선비의 길〉", null],
      ["SXmMlkkAGMc", "2024-01-19", 4, "2024.1.19 · 리베라호텔", "2024년 정기총회 — 2부 장학금 수여 · 공연 · 만찬", null],
      ["ze9KKOLOW0o", "2024-01-16", 1, "2024.1.16 올림", "영가회 10분 영상", null],
      ["ikqtWJ0jWIQ", "2023-05-15", 1, "2023.5.15 · 서울 프레스센터", "영가경제연구원 창립 세미나", "주최 영가회, 주관 (가칭)영가경제연구원, 후원 안동시. 안동 지역경제 활성화 — 고향사랑기부금 · 지역 산학연 협력 촉진방안."],
      ["fIOQMJRb5JQ", "2023-05-15", 2, "2023.5.15 · 서울 프레스센터", "영가경제연구원 창립 세미나 — 2부 고향사랑기부금 조성과 운영전략", null],
      ["dMnQmem6TJU", "2023-05-15", 3, "2023.5.15 · 서울 프레스센터", "영가경제연구원 창립 세미나 — 고향사랑기부금 약정 행사", null],
      ["-u0J8d4hIq4", "2023-05-15", 4, "2023.5.15 · 서울 프레스센터", "영가경제연구원 창립 세미나 — 라이브 중계 (1분 48초)", null],
      ["TxR_YBGEA9c", "2023-05-15", 5, "2023.5.15 · 서울 프레스센터", "영가경제연구원 창립 세미나 — 라이브 중계 (13분)", null],
      ["1dipHOhsiVw", "2023-05-15", 6, "2023.5.15 · 서울 프레스센터", "영가경제연구원 창립 세미나 — 라이브 중계 (19분)", null],
      ["3xULtUWq2lM", "2023-05-15", 7, "2023.5.15 · 서울 프레스센터", "영가경제연구원 창립 세미나 — 라이브 중계 (32분)", null],
      ["xxz0jXPSSqo", "2023-05-15", 8, "2023.5.15 · 서울 프레스센터", "영가경제연구원 창립 세미나 — 토론회 (라이브)", null],
      ["U_dX50lu13k", "2023-02-03", 1, "2023.2.3 · 풍산빌딩 대강당", "2023년 정기총회 — 문상부 회장 계묘년 인사", null],
      ["PNHP5eDCyXA", "2023-02-03", 2, "2023.2.3 · 풍산빌딩 대강당", "2023년 정기총회 — 1부 본식", "영가회(회장 문상부)."],
      ["kdm1dJHnrlw", "2023-02-03", 3, "2023.2.3 · 풍산빌딩 대강당", "2023년 정기총회 — 특강 류철균 대구경북연구원장 〈안동 문화관광과 메타버스〉", null],
      ["oHKl2ckJcQk", "2023-02-03", 4, "2023.2.3 · 풍산빌딩 대강당", "2023년 정기총회 — 2부 만찬 (사회 정종수 부회장)", null],
      ["HALr3sTJeX0", "2023-02-03", 5, "2023.2.3 · 풍산빌딩 대강당", "2023년 정기총회 — 2부 만찬장 · 류목기 회장 인사 · 신규회원 소개", null],
      ["WekcEawIQw8", "2023-02-03", 6, "2023.2 올림", "문상부 회장 취임인사 · 향후 추진 계획 발표", null],
    ];
    for (const [vid, date, part, kicker, title, desc] of NEW) {
      await client.execute({
        sql: `INSERT INTO videos
                (kicker, title, description, embed_url, provider, video_id, thumbnail_url, featured, position, event_date)
              SELECT ?, ?, ?, ?, 'youtube', ?, ?, 0, ?, ?
              WHERE NOT EXISTS (SELECT 1 FROM videos WHERE video_id = ?)`,
        args: [
          kicker, title, desc,
          `https://www.youtube.com/embed/${vid}`, vid,
          `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
          part, date, vid,
        ],
      });
    }
    await markMigration(client, "videos-add-ryujiwon-v1");
  }

  // 회원 명단 갱신 (2026-11-16) — 〈26년 신입회원〉 1~4차 자료대로.
  // 신입·명예 26명을 더하고, 탈퇴·제명·작고 회원을 뺀다. 생년·연락처는 싣지 않는다.
  // 뺄 때는 이름과 한자가 모두 맞는 행만, 더할 때는 같은 이름이 없을 때만.
  if (!(await hasMigration(client, "directory-2026-new-members-v1"))) {
    const ADD: [string, string, string][] = [
      ["김왕구", "UAE 정보학교 고문", "국군정보사령관(육군소장)"],
      ["남연호", "남연호내과의원 원장", "경희대의대 외래교수"],
      ["정문황", "합참 정책발전연구위원", "국군통신사령관(육군준장)"],
      ["황현대", "황현대법률사무소 대표변호사", "법무법인 천지인 변호사"],
      ["김창현", "하나은행 상무", "하나은행홍보본부장"],
      ["황인수", "네비웍스 상무", "육본 인사행정처장(병과장, 육군준장)"],
      ["김동진", "제이엠로보틱스대표", "중국유비테크로보틱스 한국브랜치대표"],
      ["이정권", "대화감정평가법인 북부지사장", "대화감정평가법인 총무이사, 감정평가사"],
      ["서명교", "한국에셋솔루션 대표", "서울국토관리청장"],
      ["윤흥식", "대성에너지 고문", "대성에너지 대표"],
      ["김해천", "웨스턴돔타워관리단 대표", "사우디항공시스탬관리총괄단장"],
      ["강감창", "SH공사 ESG위원장", "서울시 시의원 3선"],
      ["권정섭", "국방과학연구소 연구위원", "해군본부 감사실장(해군준장)"],
      ["권혁수", "㈜영윈 대표", "풍산중, 안동고"],
      ["박형배", "인쇄톡 대표", "안동리더스포럼 사무총장"],
      ["이정환", "국방대학교 초빙교수(육군 준장)", "창원대초빙교수"],
      ["조영두", "㈜이강물산 이사", "육군협회 지상군연구소 기획실장"],
      ["정의원", "법무법인 김엔장 고문", "국정원 사이버센터장(경안고)"],
      ["장성욱", "법무법인해법 대표변호사", "법무법인 천지인 변호사(중앙고)"],
      ["권기원", "다경에스엔디 대표", "실내건축업(풍산고)"],
      ["이원석", "면세점협회 이사장", "인천세관 수출입통관국장"],
      ["권영명", "세무법인올림대표세무사", "전 경기광주,하남세무서장(경안고)"],
      ["이재갑", "안동시의회 의장", "안동시의원(10선)"],
      ["권태형", "안동농업협동조합장", ""],
      ["임섬근", "한일시멘트영업본부 상무", "한일시멘트부산영업본부장(안동고)"],
      ["권영하", "재경 경안고 동창회장", "장보고로지스 대표(경안고)"],
    ];
    const REMOVE: [string, string][] = [
      ["김성환", "金成煥"],
      ["신승관", "辛承官"],
      ["김종승", "金鍾承"],
      ["권재혁", "權在爀"],
      ["이종훈", "李宗勳"],
      ["한춘득", "韓春得"],
      ["강주모", "康周模"],
      ["권호욱", "權鎬郁"],
      ["김경식", "金景植"],
    ];
    for (const [name, hanja] of REMOVE) {
      await client.execute({
        sql: "DELETE FROM directory_members WHERE name = ? AND hanja = ?",
        args: [name, hanja],
      });
    }
    for (const [name, position, career] of ADD) {
      await client.execute({
        sql: `INSERT INTO directory_members (name, hanja, position, career, page_no, sort_key)
              SELECT ?, NULL, ?, ?, NULL, ?
              WHERE NOT EXISTS (SELECT 1 FROM directory_members WHERE name = ?)`,
        args: [name, position, career, name, name],
      });
    }
    const cnt = await client.execute("SELECT COUNT(*) AS n FROM directory_members");
    const n = Number((cnt.rows[0] as unknown as { n: number }).n);
    if (n > 0) {
      await client.execute({
        sql: "INSERT OR REPLACE INTO directory_meta (key, value) VALUES ('count', ?)",
        args: [String(n)],
      });
      await client.execute({
        sql: "INSERT OR REPLACE INTO directory_meta (key, value) VALUES ('label', ?)",
        args: ["2026년 1월 1일 회원수첩과 2026년 신입회원(1~4차)"],
      });
    }
    await markMigration(client, "directory-2026-new-members-v1");
  }

  // 2026년 4차 운영협의회 (2026-11-16) — 아카이브 행사 글과 자료실 글.
  // 자료실 첨부는 연락처·통장사본·후원자별 금액 등을 가린 사본(public/board-files/)이다.
  if (!(await hasMigration(client, "unyeong-4cha-2026-v1"))) {
    await restoreArticlesFromFiles(client, [["moim", "9dae-2026-unyeong-4cha"]]);
    const title = "2026년 4차 운영협의회";
    const dup = await client.execute({ sql: "SELECT id FROM posts WHERE title = ? LIMIT 1", args: [title] });
    if (dup.rows.length === 0) {
      const file = path.join(process.cwd(), "public", "board-files", "2026-4-unyeong-hyeopuihoe.pdf");
      const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
      const r = await client.execute({
        sql: `INSERT INTO posts (kind, title, body, author_id, author_name, pinned, doc_date)
              VALUES ('material', ?, ?, NULL, '관리자', 0, '2026-11-16')`,
        args: [
          title,
          "2026년 11월 16일(월) 4차 운영협의회 자료입니다. 통장사본, 후원자별 금액, 연락처, 회원 출생 연도 등은 가려서 올렸습니다.",
        ],
      });
      await client.execute({
        sql: `INSERT INTO post_attachments (post_id, file_url, file_name, file_size, mime, position)
              VALUES (?, ?, ?, ?, 'application/pdf', 0)`,
        args: [Number(r.lastInsertRowid), "/board-files/2026-4-unyeong-hyeopuihoe.pdf", "26-4차 운영협의회.pdf", size],
      });
    }
    await markMigration(client, "unyeong-4cha-2026-v1");
  }

  // 영가회보 9-6호 (2026-11-17) — 행사 5건·기고 7건을 지면 원문으로 올리고,
  // 갤러리 2026년에 아직 없는 행사(6.30 역대회장 오찬 간담회) 앨범을 더한다.
  // 5.27 운영협의회·6.24 포럼은 이미 앨범이 있어 더하지 않는다.
  if (!(await hasMigration(client, "hoebo-9-6-restore-v1"))) {
    await restoreArticlesFromFiles(client, [
      ["moim", "hoebo-9-6-forum4-ai-gaechoe"],
      ["moim", "hoebo-9-6-jaegyeong-andong-hyangwoohoe-chonghoe"],
      ["moim", "hoebo-9-6-unyeong-hyeopuihoe-2cha"],
      ["moim", "hoebo-9-6-yeokdae-hoejang-ochan"],
      ["moim", "hoebo-9-6-yeongga-forum-5-kwon-inso"],
      ["geul", "hoebo-9-6-andong-jeongsin-gwonwono"],
      ["geul", "hoebo-9-6-gorye-apmadang-andong"],
      ["geul", "hoebo-9-6-gyeongbukseon-dosihwa"],
      ["geul", "hoebo-9-6-jeontong-honrye-chammeut"],
      ["geul", "hoebo-9-6-nongji-soyu-iyong-ha"],
      ["geul", "hoebo-9-6-sangsok-1gagu2jutaek"],
      ["geul", "hoebo-9-6-yean-yissi-chunghyo"],
    ]);
    const gfile = path.join(process.cwd(), "content", "gallery", "events-2026.json");
    if (fs.existsSync(gfile)) {
      type Ev = {
        slug: string; year: number; event_date: string | null; name: string;
        description: string; source: string;
        photos: { url: string; title: string; source: string }[];
      };
      for (const e of JSON.parse(fs.readFileSync(gfile, "utf8")) as Ev[]) {
        const desc = [e.description, e.source].filter(Boolean).join(" · ");
        await client.execute({
          sql: `INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position, year, event_date, hidden)
                VALUES (?, ?, ?, ?, 0, ?, ?, 0)`,
          args: [e.name, e.slug, desc, e.photos[0]?.url ?? null, e.year, e.event_date],
        });
        const found = await client.execute({ sql: "SELECT id FROM photo_categories WHERE slug = ?", args: [e.slug] });
        const cid = Number((found.rows[0] as unknown as { id: number }).id);
        const have = await client.execute({ sql: "SELECT COUNT(*) AS n FROM photos WHERE category_id = ?", args: [cid] });
        if (Number((have.rows[0] as unknown as { n: number }).n) === e.photos.length) continue;
        await client.batch(
          [
            { sql: "DELETE FROM photos WHERE category_id = ?", args: [cid] },
            ...e.photos.map((ph, pos) => ({
              sql: `INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility)
                    VALUES (?, ?, ?, ?, ?, ?, 'public')`,
              args: [cid, ph.title, ph.source, ph.url, e.event_date ?? String(e.year), pos] as (string | number | null)[],
            })),
          ],
          "write"
        );
      }
    }
    await markMigration(client, "hoebo-9-6-restore-v1");
  }

  // 갤러리 행사 앨범 (2026-11-16) — 영가회보 8-1~8-13호·《영가회 40년사》를 스캔해
  // 뽑은 사진 중 확실한 행사 사진만, 연도 안에 행사별 앨범으로 만든다.
  // 데이터: content/gallery/events.json, 사진: public/archive-photos/gallery/.
  // 2025·2026년 앨범은 그대로 두고, 그 이전(연도 미정 포함)의 옛 앨범은 숨긴다.
  if (!(await hasMigration(client, "gallery-events-2024-v3"))) {
    const file = path.join(process.cwd(), "content", "gallery", "events.json");
    if (fs.existsSync(file)) {
      type Ev = {
        slug: string; year: number; event_date: string | null; name: string;
        description: string; source: string;
        photos: { url: string; title: string; source: string }[];
      };
      const events: Ev[] = JSON.parse(fs.readFileSync(file, "utf8"));
      // 없는 앨범·사진만 채운다 (지우지 않는다). 여러 곳에서 동시에 돌아도 겹치거나
      // 서로 지우지 않도록 슬러그 유일 제약(INSERT OR IGNORE)에 맡긴다 — v2 에서는
      // 지웠다 다시 넣는 방식이라 겹쳐 돌 때 앨범 9개가 빠졌다.
      for (const e of events) {
        const desc = [e.description, e.source].filter(Boolean).join(" · ");
        await client.execute({
          sql: `INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position, year, event_date, hidden)
                VALUES (?, ?, ?, ?, 0, ?, ?, 0)`,
          args: [e.name, e.slug, desc, e.photos[0]?.url ?? null, e.year, e.event_date],
        });
        const found = await client.execute({
          sql: "SELECT id FROM photo_categories WHERE slug = ?",
          args: [e.slug],
        });
        const cid = Number((found.rows[0] as unknown as { id: number }).id);
        // 사진 수가 맞는 앨범은 건드리지 않는다
        const have = await client.execute({
          sql: "SELECT COUNT(*) AS n FROM photos WHERE category_id = ?",
          args: [cid],
        });
        if (Number((have.rows[0] as unknown as { n: number }).n) === e.photos.length) continue;
        // 모자라거나 비었으면 그 앨범의 사진만 한 번에(하나의 쓰기로) 다시 넣는다
        await client.batch(
          [
            { sql: "DELETE FROM photos WHERE category_id = ?", args: [cid] },
            ...e.photos.map((ph, pos) => ({
              sql: `INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility)
                    VALUES (?, ?, ?, ?, ?, ?, 'public')`,
              args: [cid, ph.title, ph.source, ph.url, e.event_date ?? String(e.year), pos] as (string | number | null)[],
            })),
          ],
          "write"
        );
      }
      await client.execute(
        "UPDATE photo_categories SET hidden = 1 WHERE slug NOT LIKE 'ev-%' AND (year IS NULL OR year <= 2024)"
      );
    }
    await markMigration(client, "gallery-events-2024-v3");
  }

  // 작고하신 이종훈 원로회원 — 수첩의 '李'가 호환 한자(U+F9E1)라 v1 에서 지워지지
  // 않았다. 이름과 수첩 쪽(15쪽)·경력으로 맞춰 지우고 인원수를 다시 센다.
  if (!(await hasMigration(client, "directory-2026-new-members-v2"))) {
    await client.execute({
      sql: "DELETE FROM directory_members WHERE name = '이종훈' AND page_no = 15 AND career = '한국전력공사 사장'",
      args: [],
    });
    const cnt = await client.execute("SELECT COUNT(*) AS n FROM directory_members");
    const n = Number((cnt.rows[0] as unknown as { n: number }).n);
    if (n > 0) {
      await client.execute({
        sql: "INSERT OR REPLACE INTO directory_meta (key, value) VALUES ('count', ?)",
        args: [String(n)],
      });
    }
    await markMigration(client, "directory-2026-new-members-v2");
  }

  // ─── 갤러리를 연도 ▸ 행사로 다시 묶는다 (2026-09-30) ──
  // 그동안 갤러리는 인물·자료·정경·행사·영가회보 다섯 묶음이었다.
  // 맨 위를 연도로 나누고, 그 아래에 행사별 앨범을 두도록 옮긴다.
  if (!(await hasMigration(client, "gallery-by-year-v1"))) {
    /** 앨범을 만들고 id 를 돌려준다. 이미 있으면 연도·행사일만 채운다. */
    const ensureAlbum = async (
      slug: string,
      name: string,
      description: string | null,
      eventDate: string | null,
      position: number,
    ): Promise<number> => {
      const year = eventDate ? Number(eventDate.slice(0, 4)) : null;
      await client.execute({
        sql: `INSERT OR IGNORE INTO photo_categories
                (name, slug, description, position, year, event_date)
              VALUES (?, ?, ?, ?, ?, ?)`,
        args: [name, slug, description, position, year, eventDate],
      });
      await client.execute({
        sql: `UPDATE photo_categories
                 SET name = ?, description = COALESCE(?, description),
                     year = ?, event_date = ?, position = ?
               WHERE slug = ?`,
        args: [name, description, year, eventDate, position, slug],
      });
      const r = await client.execute({
        sql: "SELECT id FROM photo_categories WHERE slug = ?",
        args: [slug],
      });
      return Number(r.rows[0].id);
    };

    // 1) 《영가회보》 지면 사진 — 호별 앨범으로.
    //    사진의 taken_at 은 대부분 그 호의 발행일이라 가장 늦은 날짜를 발행일로 본다.
    const issues = await client.execute(`
      SELECT substr(image_url, 23, instr(substr(image_url, 23), '/') - 1) AS issue,
             MAX(taken_at) AS pub,
             COUNT(*) AS n
        FROM photos
       WHERE image_url LIKE '/archive-photos/hoebo/%'
       GROUP BY issue
    `);
    for (const row of issues.rows) {
      const r = row as unknown as Record<string, unknown>;
      const issue = String(r.issue);
      const pub = r.pub != null ? String(r.pub).slice(0, 10) : null;
      if (!issue) continue;
      const id = await ensureAlbum(
        `hoebo-${issue}-jimyeon`,
        `영가회보 ${issue}호 지면`,
        `《영가회보》 ${issue}호 지면에 실린 사진`,
        pub,
        900,
      );
      await client.execute({
        sql: `UPDATE photos SET category_id = ?
               WHERE image_url LIKE ?`,
        args: [id, `/archive-photos/hoebo/${issue}/%`],
      });
    }

    // 2) 나머지 사진 — 찍은 날짜별로 묶는다. 같은 날 찍힌 사진은 한 행사로 본다.
    //    아래 표에 있는 날짜는 그 행사 이름을 쓰고, 없으면 날짜만 적는다.
    const EVENT_NAMES: Record<string, string> = {
      "2021-09-30": "서면 임시총회 — 회칙 전면개정",
      "2021-11-30": "제1차 영가희망포럼",
      "2022-10-25": "문화유적 탐방",
      "2023-02-03": "정기총회 및 신년회",
      "2024-01-19": "정기총회 · 신년하례",
      "2024-02-29": "영가회 모임",
      "2024-04-23": "예천지역 문화탐방",
      "2025-02-07": "정기총회 — 회장 이·취임과 영가문화상 시상",
      "2025-02-15": "1차 운영협의회",
      "2025-03-07": "사단법인 설립 창립총회 · 이사회",
      "2025-04-23": "원로회원 간담회",
      "2025-06-18": "제1회 영가포럼 · 신입회원 환영",
      "2025-09-01": "이사회 및 운영위원회",
      "2025-09-10": "제2회 영가포럼 — 국회의원회관",
      "2025-10-15": "제3회 영가포럼 · 6차 원로회원 간담회",
      "2025-11-04": "4차 운영위원회",
      "2025-11-22": "1차 역대회장 간담회",
      "2026-01-07": "신년회 및 제49차 정기총회",
      "2026-03-04": "상생지원위원회 출범",
      "2026-03-19": "중국 무이산 해외문화탐방",
      "2026-04-15": "제4회 영가포럼 · 7차 원로회원 간담회",
      "2026-05-27": "운영협의회",
      "2026-06-24": "제5회 영가포럼 · 신입회원 환영회",
      "2026-06-30": "2차 역대회장 간담회",
      "2026-09-10": "제6회 영가포럼 — 안동의 고려문화",
    };

    const days = await client.execute(`
      SELECT date(taken_at) AS d, COUNT(*) AS n
        FROM photos
       WHERE taken_at IS NOT NULL AND taken_at <> ''
         AND image_url NOT LIKE '/archive-photos/hoebo/%'
       GROUP BY d
       ORDER BY d
    `);
    for (const row of days.rows) {
      const r = row as unknown as Record<string, unknown>;
      const d = r.d != null ? String(r.d) : "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
      const [y, m, dd] = d.split("-");
      const label = EVENT_NAMES[d] ?? "사진";
      const id = await ensureAlbum(
        `day-${d}`,
        `${Number(m)}월 ${Number(dd)}일 ${label}`,
        null,
        d,
        100,
      );
      await client.execute({
        sql: `UPDATE photos SET category_id = ?
               WHERE date(taken_at) = ?
                 AND image_url NOT LIKE '/archive-photos/hoebo/%'`,
        args: [id, d],
      });
      void y;
    }

    // 3) 아직 안 올린 사진을 받을 자리 — 폴더에 있는 행사만큼 앨범을 미리 만들어 둔다.
    const PLANNED: [string, string][] = [
      ["2024-01-19", "정기총회 · 신년하례"],
      ["2024-02-29", "영가회 모임"],
      ["2025-02-07", "신년회 · 이취임식"],
      ["2025-02-15", "1차 운영협의회"],
      ["2025-03-07", "사단법인 설립 창립총회 · 이사회"],
      ["2025-04-23", "원로회원 간담회"],
      ["2025-06-18", "신입회원 환영"],
      ["2025-09-01", "이사회 및 운영위원회"],
      ["2025-09-10", "제2회 영가포럼 — 국회의원회관"],
      ["2025-10-15", "원로 간담회"],
      ["2025-11-04", "4차 운영위원회"],
      ["2026-01-07", "신년인사회 · 제49차 정기총회"],
      ["2026-03-19", "중국 무이산 문화탐방"],
      ["2026-05-27", "운영협의회"],
      ["2026-06-24", "신입회원 환영회"],
    ];
    for (const [d, label] of PLANNED) {
      const [, m, dd] = d.split("-");
      await ensureAlbum(`day-${d}`, `${Number(m)}월 ${Number(dd)}일 ${label}`, null, d, 100);
    }

    await markMigration(client, "gallery-by-year-v1");
  }

  // 옛 행사 사진 가운데 현수막에 날짜가 적힌 것 (2026-09-30)
  // 스캔한 옛 사진이라 촬영일이 비어 있었다. 사진 속 현수막을 읽어 채운다.
  // 여기 없는 사진은 날짜를 알 수 없어 그대로 둔다 — 집무실에서 채울 수 있다.
  if (!(await hasMigration(client, "old-photo-dates-v1"))) {
    const DATED: [string, string, string][] = [
      // [파일 이름, 촬영일, 현수막에 적힌 행사]
      ["mpd3k8z1-2fb59d981956", "2002-01-09", "2002년 신년하례회"],
      ["mpd3lng0-7c1b7df1b1a0", "2003-01-15", "2003년 신년하례회"],
      ["mpd3n4te-b58423cdc96e", "2009-09-25", "2009년도 하반기 문화유적 탐방 (주왕산)"],
      ["mpd3n5q6-14e2ae43bca5", "2010-01-13", "2010년 신년하례회 및 정기총회"],
      ["mpd3n73o-87f08d2b55bb", "2011-01-07", "2011년 신년하례회 및 정기총회"],
    ];
    const EVENT_NAMES2: Record<string, string> = {
      "2002-01-09": "신년하례회",
      "2003-01-15": "신년하례회 · 3대 금창태 회장 취임",
      "2009-09-25": "하반기 문화유적 탐방 — 주왕산",
      "2010-01-13": "신년하례회 · 정기총회 — 영가문화상 제3회",
      "2011-01-07": "신년하례회 · 정기총회 — 5대 류종묵 회장 취임",
    };
    for (const [file, day, caption] of DATED) {
      const url = `https://cdn.yeongga.com/gallery/${file}.jpg`;
      const [, m, dd] = day.split("-");
      const year = Number(day.slice(0, 4));
      const slug = `day-${day}`;
      const name = `${Number(m)}월 ${Number(dd)}일 ${EVENT_NAMES2[day] ?? "사진"}`;
      await client.execute({
        sql: `INSERT OR IGNORE INTO photo_categories
                (name, slug, description, position, year, event_date)
              VALUES (?, ?, ?, ?, ?, ?)`,
        args: [name, slug, null, 100, year, day],
      });
      const r = await client.execute({
        sql: "SELECT id FROM photo_categories WHERE slug = ?",
        args: [slug],
      });
      const catId = Number(r.rows[0].id);
      await client.execute({
        sql: `UPDATE photos
                 SET taken_at = ?, category_id = ?,
                     title = COALESCE(NULLIF(title, ''), ?)
               WHERE image_url = ?`,
        args: [day, catId, caption, url],
      });
    }
    await markMigration(client, "old-photo-dates-v1");
  }





  // 일회성: 32~48번 사람 챕터 글의 대표 이미지(cover) 일괄 제거
  if (!(await hasMigration(client, "clear-saram-32-48-covers-v1"))) {
    const slugs = [
      "1dae-kim-haegil", "2dae-ryu-mokgi", "3dae-geum-changtae",
      "4dae-heo-dongjin", "5dae-ryu-jongmuk", "6dae-kim-bonggu",
      "7dae-kim-gyedong",
      "myungsa-lee-huibeom", "myungsa-kwon-oeul", "myungsa-kwon-yeongbok",
      "myungsa-kim-gwangrim", "myungsa-kim-wonjung", "myungsa-lee-jaebeom",
      "myungsa-kwon-ryeonggeon", "myungsa-lee-yongtae",
      "myungsa-hwang-hyeontak", "myungsa-kim-huigon",
    ];
    for (const slug of slugs) {
      await client.execute({
        sql: `UPDATE articles SET cover = NULL, updated_at = CURRENT_TIMESTAMP
              WHERE chapter = ? AND slug = ?`,
        args: ["saram", slug],
      });
    }
    await markMigration(client, "clear-saram-32-48-covers-v1");
  }

  // 일회성 복원: 류목기 회장 글 본문 — 사진 업로드 후 본문이 깨졌다는 보고에 따른 자동 복구
  if (!(await hasMigration(client, "restore-2dae-ryu-mokgi-v1"))) {
    try {
      const filePath = path.join(
        process.cwd(),
        "content",
        "articles",
        "saram",
        "2dae-ryu-mokgi.md"
      );
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, "utf8");
        const { content } = matter(raw);
        const html = await renderMarkdown(content);
        await client.execute({
          sql: `UPDATE articles SET body = ?, updated_at = CURRENT_TIMESTAMP
                WHERE chapter = ? AND slug = ?`,
          args: [html, "saram", "2dae-ryu-mokgi"],
        });
      }
    } catch (e) {
      console.warn("[restore-2dae-ryu-mokgi-v1] 실패:", e);
    }
    await markMigration(client, "restore-2dae-ryu-mokgi-v1");
  }

  // 일회성: 콘텐츠 파일에서 모든 글의 본문·메타데이터 강제 갱신
  // 시드는 INSERT OR IGNORE라 기존 슬러그의 본문이 갱신되지 않는 한계가 있어,
  // 회원 기고문·회장 평전·안동 향토 자료 등을 양질로 보강한 결을 DB에도 반영하기 위한 일회성
  if (!(await hasMigration(client, "refresh-articles-content-v1"))) {
    try {
      const articlesDir = path.join(process.cwd(), "content", "articles");
      if (fs.existsSync(articlesDir)) {
        for (const chapterSlug of fs.readdirSync(articlesDir)) {
          const chapterDir = path.join(articlesDir, chapterSlug);
          if (!fs.statSync(chapterDir).isDirectory()) continue;
          for (const file of fs.readdirSync(chapterDir)) {
            if (!file.endsWith(".md") || file.startsWith("._")) continue;
            const slug = file.replace(/\.md$/, "");
            const raw = fs.readFileSync(path.join(chapterDir, file), "utf8");
            const { data, content } = matter(raw);
            const html = await renderMarkdown(content);
            const v = String(data.visibility ?? "public").toLowerCase();
            const mdHidden = v === "hidden" || v === "draft" ? 1 : 0;
            const visibility =
              v === "members-only" || v === "members" || v === "private"
                ? "members-only"
                : "public";
            await client.execute({
              sql: `UPDATE articles SET
                      title = ?, subtitle = ?, author = ?, excerpt = ?,
                      cover = ?, date = ?, visibility = ?, body = ?,
                      hidden = CASE WHEN ? = 1 THEN 1 ELSE hidden END,
                      updated_at = CURRENT_TIMESTAMP
                    WHERE chapter = ? AND slug = ?`,
              args: [
                String(data.title ?? slug),
                data.subtitle ? String(data.subtitle) : null,
                data.author ? String(data.author) : null,
                data.excerpt ? String(data.excerpt) : null,
                data.cover ? String(data.cover) : null,
                toIsoDate(data.date),
                visibility,
                html,
                mdHidden,
                chapterSlug,
                slug,
              ],
            });
          }
        }
      }
    } catch (e) {
      console.warn("[refresh-articles-content-v1] 실패:", e);
    }
    await markMigration(client, "refresh-articles-content-v1");
  }

  // 일회성 v2: 〈결〉 단어 과다 사용 톤앤매너 정리(89편) 반영
  // v1과 동일 로직 — 콘텐츠 파일에서 모든 글의 본문·메타데이터 강제 갱신
  if (!(await hasMigration(client, "refresh-articles-content-v2"))) {
    try {
      const articlesDir = path.join(process.cwd(), "content", "articles");
      if (fs.existsSync(articlesDir)) {
        for (const chapterSlug of fs.readdirSync(articlesDir)) {
          const chapterDir = path.join(articlesDir, chapterSlug);
          if (!fs.statSync(chapterDir).isDirectory()) continue;
          for (const file of fs.readdirSync(chapterDir)) {
            if (!file.endsWith(".md") || file.startsWith("._")) continue;
            const slug = file.replace(/\.md$/, "");
            const raw = fs.readFileSync(path.join(chapterDir, file), "utf8");
            const { data, content } = matter(raw);
            const html = await renderMarkdown(content);
            const v = String(data.visibility ?? "public").toLowerCase();
            const mdHidden = v === "hidden" || v === "draft" ? 1 : 0;
            const visibility =
              v === "members-only" || v === "members" || v === "private"
                ? "members-only"
                : "public";
            await client.execute({
              sql: `UPDATE articles SET
                      title = ?, subtitle = ?, author = ?, excerpt = ?,
                      cover = ?, date = ?, visibility = ?, body = ?,
                      hidden = CASE WHEN ? = 1 THEN 1 ELSE hidden END,
                      updated_at = CURRENT_TIMESTAMP
                    WHERE chapter = ? AND slug = ?`,
              args: [
                String(data.title ?? slug),
                data.subtitle ? String(data.subtitle) : null,
                data.author ? String(data.author) : null,
                data.excerpt ? String(data.excerpt) : null,
                data.cover ? String(data.cover) : null,
                toIsoDate(data.date),
                visibility,
                html,
                mdHidden,
                chapterSlug,
                slug,
              ],
            });
          }
        }
      }
    } catch (e) {
      console.warn("[refresh-articles-content-v2] 실패:", e);
    }
    await markMigration(client, "refresh-articles-content-v2");
  }

  // 일회성 v3: visibility: hidden MD 파일 → DB hidden = 1 반영
  if (!(await hasMigration(client, "refresh-articles-content-v3"))) {
    try {
      const articlesDir = path.join(process.cwd(), "content", "articles");
      if (fs.existsSync(articlesDir)) {
        for (const chapterSlug of fs.readdirSync(articlesDir)) {
          const chapterDir = path.join(articlesDir, chapterSlug);
          if (!fs.statSync(chapterDir).isDirectory()) continue;
          for (const file of fs.readdirSync(chapterDir)) {
            if (!file.endsWith(".md") || file.startsWith("._")) continue;
            const slug = file.replace(/\.md$/, "");
            const raw = fs.readFileSync(path.join(chapterDir, file), "utf8");
            const { data } = matter(raw);
            const v = String(data.visibility ?? "public").toLowerCase();
            if (v === "hidden" || v === "draft") {
              await client.execute({
                sql: `UPDATE articles SET hidden = 1, updated_at = CURRENT_TIMESTAMP WHERE chapter = ? AND slug = ?`,
                args: [chapterSlug, slug],
              });
            }
          }
        }
      }
    } catch (e) {
      console.warn("[refresh-articles-content-v3] 실패:", e);
    }
    await markMigration(client, "refresh-articles-content-v3");
  }

  // 일회성 v4: MD 파일 전체 재갱신 — 복원 완료된 articles의 제목·본문이
  //             프로덕션 DB에 아직 플레이스홀더로 남아 있는 경우를 위해
  if (!(await hasMigration(client, "refresh-articles-content-v4"))) {
    try {
      const articlesDir = path.join(process.cwd(), "content", "articles");
      if (fs.existsSync(articlesDir)) {
        for (const chapterSlug of fs.readdirSync(articlesDir)) {
          const chapterDir = path.join(articlesDir, chapterSlug);
          if (!fs.statSync(chapterDir).isDirectory()) continue;
          for (const file of fs.readdirSync(chapterDir)) {
            if (!file.endsWith(".md") || file.startsWith("._")) continue;
            const slug = file.replace(/\.md$/, "");
            const raw = fs.readFileSync(path.join(chapterDir, file), "utf8");
            const { data, content } = matter(raw);
            const html = await renderMarkdown(content);
            const v = String(data.visibility ?? "public").toLowerCase();
            const mdHidden = v === "hidden" || v === "draft" ? 1 : 0;
            const visibility =
              v === "members-only" || v === "members" || v === "private"
                ? "members-only"
                : "public";
            await client.execute({
              sql: `UPDATE articles SET
                      title = ?, subtitle = ?, author = ?, excerpt = ?,
                      cover = ?, date = ?, visibility = ?, body = ?,
                      hidden = CASE WHEN ? = 1 THEN 1 ELSE hidden END,
                      updated_at = CURRENT_TIMESTAMP
                    WHERE chapter = ? AND slug = ?`,
              args: [
                String(data.title ?? slug),
                data.subtitle ? String(data.subtitle) : null,
                data.author ? String(data.author) : null,
                data.excerpt ? String(data.excerpt) : null,
                data.cover ? String(data.cover) : null,
                toIsoDate(data.date),
                visibility,
                html,
                mdHidden,
                chapterSlug,
                slug,
              ],
            });
          }
        }
      }
    } catch (e) {
      console.warn("[refresh-articles-content-v4] 실패:", e);
    }
    await markMigration(client, "refresh-articles-content-v4");
  }

  // 마이그레이션: 마크다운 본문 → HTML (한 번만, 전체 스캔 부담 큼)
  if (!(await hasMigration(client, "markdown-to-html-v1"))) {
    const mdRows = await client.execute("SELECT id, body FROM articles");
    for (const row of mdRows.rows) {
      const id = Number(row.id);
      const body = String(row.body);
      if (looksLikeHTML(body)) continue;
      const html = await renderMarkdown(body);
      await client.execute({
        sql: "UPDATE articles SET body = ?, updated_at = updated_at WHERE id = ?",
        args: [html, id],
      });
    }
    await markMigration(client, "markdown-to-html-v1");
  }

  // moim-cover-v5: 행사 articles에 앨범 사진 갤러리 삽입 + cover 설정
  if (!(await hasMigration(client, "moim-cover-v5"))) {
    function makeGalleryHtml(photos: string[]): string {
      if (photos.length === 0) return "";
      if (photos.length === 1) {
        return `<figure data-type="image" data-align="center" data-width="medium" class="article-figure align-center size-medium"><img src="${photos[0]}" alt=""></figure>`;
      }
      const layout =
        photos.length === 2 ? "row-2" : photos.length === 3 ? "row-3" : "grid-2";
      const imagesJson = JSON.stringify(photos.map((url) => ({ src: url, alt: "" })));
      const items = photos
        .map((url) => `<figure class="gallery-item"><img src="${url}" alt=""></figure>`)
        .join("");
      return `<div data-type="image-gallery" data-layout="${layout}" data-images='${imagesJson}' class="image-gallery layout-${layout}">${items}</div>`;
    }

    const mapping: { slug: string; photos: string[] }[] = [
      {
        slug: "2024-jeonggi-chonghoe",
        photos: [
          "/archive-photos/events/2024-01-19-01.jpg",
          "/archive-photos/events/2024-01-19-02.jpg",
          "/archive-photos/events/2024-01-19-03.jpg",
          "/archive-photos/events/2024-01-19-04.jpg",
          "/archive-photos/events/2024-01-19-05.jpg",
          "/archive-photos/events/2024-01-19-06.jpg",
          "/archive-photos/events/2024-01-19-07.jpg",
          "/archive-photos/events/2024-01-19-08.jpg",
          "/archive-photos/events/2024-01-19-09.jpg",
          "/archive-photos/events/2024-01-19-10.jpg",
          "/archive-photos/gallery/2024/2024-0119-chonghoe/01.webp",
          "/archive-photos/gallery/2024/2024-0119-chonghoe/02.webp",
          "/archive-photos/gallery/2024/2024-0119-chonghoe/03.webp",
          "/archive-photos/gallery/2024/2024-0119-chonghoe/04.webp",
        ],
      },
      {
        slug: "9dae-2025-jeonggi-chonghoe",
        photos: [
          "/archive-photos/events/2025-02-07-01.jpg",
          "/archive-photos/events/2025-02-07-02.jpg",
          "/archive-photos/events/2025-02-07-03.jpg",
          "/archive-photos/events/2025-02-07-04.jpg",
          "/archive-photos/events/2025-02-07-05.jpg",
          "/archive-photos/events/2025-02-07-06.jpg",
          "/archive-photos/events/2025-02-07-07.jpg",
          "/archive-photos/events/2025-02-07-08.jpg",
          "/archive-photos/events/2025-02-07-09.jpg",
          "/archive-photos/events/2025-02-07-10.jpg",
        ],
      },
      {
        slug: "9dae-2025-sanbul-seonggeum",
        photos: [
          "/archive-photos/events/2025-04-23-01.jpg",
          "/archive-photos/events/2025-04-23-02.jpg",
          "/archive-photos/events/2025-04-23-03.jpg",
          "/archive-photos/events/2025-04-23-04.jpg",
          "/archive-photos/events/2025-04-23-05.jpg",
          "/archive-photos/events/2025-04-23-06.jpg",
          "/archive-photos/events/2025-04-23-07.jpg",
          "/archive-photos/events/2025-04-23-08.jpg",
          "/archive-photos/events/2025-04-23-09.jpg",
        ],
      },
      {
        slug: "9dae-2025-forum-1",
        photos: [
          "/archive-photos/events/2025-06-18-03.jpg",
          "/archive-photos/events/2025-06-18-01.jpg",
          "/archive-photos/events/2025-06-18-02.jpg",
          "/archive-photos/events/2025-06-18-04.jpg",
          "/archive-photos/events/2025-06-18-05.jpg",
          "/archive-photos/events/2025-06-18-06.jpg",
        ],
      },
      {
        slug: "9dae-2025-hoemu",
        photos: [
          "/archive-photos/events/2025-09-01-01.jpg",
          "/archive-photos/events/2025-09-01-02.jpg",
          "/archive-photos/events/2025-09-01-03.jpg",
          "/archive-photos/events/2025-09-01-04.jpg",
        ],
      },
      {
        slug: "9dae-2025-forum-2",
        photos: [
          "/archive-photos/events/2025-09-10-01.jpg",
          "/archive-photos/events/2025-09-10-02.jpg",
          "/archive-photos/events/2025-09-10-03.jpg",
          "/archive-photos/events/2025-09-10-04.jpg",
          "/archive-photos/events/2025-09-10-05.jpg",
          "/archive-photos/events/2025-09-10-06.jpg",
          "/archive-photos/events/2025-09-10-07.jpg",
          "/archive-photos/events/2025-09-10-08.jpg",
          "/archive-photos/events/2025-09-10-09.jpg",
          "/archive-photos/events/2025-09-10-10.jpg",
        ],
      },
      {
        slug: "9dae-2025-forum-3-wonro-6cha",
        photos: [
          "/archive-photos/events/2025-10-15-01.jpg",
          "/archive-photos/events/2025-10-15-02.jpg",
          "/archive-photos/events/2025-10-15-03.jpg",
          "/archive-photos/events/2025-10-15-04.jpg",
          "/archive-photos/events/2025-10-15-05.jpg",
          "/archive-photos/events/2025-10-15-06.jpg",
          "/archive-photos/events/2025-10-15-07.jpg",
          "/archive-photos/events/2025-10-15-08.jpg",
          "/archive-photos/events/2025-10-15-09.jpg",
        ],
      },
      {
        slug: "9dae-2025-yeokdae-hoejang-1cha",
        photos: [
          "/archive-photos/events/2025-11-04-01.jpg",
          "/archive-photos/events/2025-11-04-02.jpg",
          "/archive-photos/events/2025-11-04-03.jpg",
          "/archive-photos/events/2025-11-04-04.jpg",
        ],
      },
      {
        slug: "9dae-2026-sinnyeon-chonghoe-49",
        photos: [
          "/archive-photos/events/2026-01-07-02.jpg",
          "/archive-photos/events/2026-01-07-03.jpg",
          "/archive-photos/events/2026-01-07-04.jpg",
          "/archive-photos/events/2026-01-07-05.jpg",
          "/archive-photos/events/2026-01-07-06.jpg",
          "/archive-photos/events/2026-01-07-01.jpg",
          "/archive-photos/events/2026-01-07-07.jpg",
          "/archive-photos/events/2026-01-07-08.jpg",
          "/archive-photos/events/2026-01-07-09.jpg",
          "/archive-photos/events/2026-01-07-10.jpg",
          "/archive-photos/events/2026-01-07-11.jpg",
        ],
      },
      {
        slug: "9dae-2026-forum-4-wonro-7cha",
        photos: [
          "/archive-photos/events/2026-03-19-06.jpg",
          "/archive-photos/events/2026-03-19-02.jpg",
          "/archive-photos/events/2026-03-19-03.jpg",
          "/archive-photos/events/2026-03-19-01.jpg",
          "/archive-photos/events/2026-03-19-04.jpg",
          "/archive-photos/events/2026-03-19-05.jpg",
          "/archive-photos/events/2026-03-19-07.jpg",
          "/archive-photos/events/2026-03-19-08.jpg",
          "/archive-photos/events/2026-03-19-09.jpg",
          "/archive-photos/events/2026-03-19-10.jpg",
          "/archive-photos/events/2026-03-19-11.jpg",
        ],
      },
      {
        slug: "9dae-2026-hoemu",
        photos: [
          "/archive-photos/events/2026-05-27-01.jpg",
          "/archive-photos/events/2026-05-27-02.jpg",
          "/archive-photos/events/2026-05-27-03.jpg",
          "/archive-photos/events/2026-05-27-04.jpg",
        ],
      },
      {
        slug: "9dae-2026-forum-5",
        photos: [
          "/archive-photos/events/2026-06-24-01.jpg",
          "/archive-photos/events/2026-06-24-02.jpg",
          "/archive-photos/events/2026-06-24-03.jpg",
          "/archive-photos/events/2026-06-24-04.jpg",
          "/archive-photos/events/2026-06-24-05.jpg",
          "/archive-photos/events/2026-06-24-06.jpg",
          "/archive-photos/events/2026-06-24-07.jpg",
          "/archive-photos/events/2026-06-24-08.jpg",
          "/archive-photos/events/2026-06-24-09.jpg",
          "/archive-photos/events/2026-06-24-10.jpg",
          "/archive-photos/events/2026-06-24-11.jpg",
          "/archive-photos/events/2026-06-24-12.jpg",
          "/archive-photos/events/2026-06-24-13.jpg",
          "/archive-photos/events/2026-06-24-14.jpg",
          "/archive-photos/events/2026-06-24-15.jpg",
          "/archive-photos/events/2026-06-24-16.jpg",
        ],
      },
      {
        slug: "9dae-2026-yeokdae-hoejang-2cha",
        photos: ["/archive-photos/gallery/2026/2026-0630-yeokdae/01.webp"],
      },
    ];

    for (const { slug, photos } of mapping) {
      if (photos.length === 0) continue;
      const coverUrl = photos[0];
      const galleryHtml = makeGalleryHtml(photos);
      const { rows } = await client.execute({
        sql: "SELECT body FROM articles WHERE chapter='moim' AND slug=?",
        args: [slug],
      });
      if (rows.length === 0) continue;
      const existingBody = String(rows[0].body ?? "");
      // 이미 갤러리가 있으면 중복 삽입 방지
      if (
        existingBody.includes('data-type="image-gallery"') ||
        existingBody.includes('data-type="image"')
      ) {
        continue;
      }
      await client.execute({
        sql: "UPDATE articles SET body=?, cover=?, updated_at=CURRENT_TIMESTAMP WHERE chapter='moim' AND slug=?",
        args: [galleryHtml + existingBody, coverUrl, slug],
      });
    }
    await markMigration(client, "moim-cover-v5");
  }

  // 9대 회장 연혁 사진 삽입 (2026-11-22) — 각 △ 항목 아래 fullwidth 사진 삽입
  // v2: allowDangerousHtml 활성화 후 재실행
  if (!(await hasMigration(client, "yeongi-9dae-chuim-photos-v2"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "9dae-chuim"]]);
    await markMigration(client, "yeongi-9dae-chuim-photos-v2");
  }

  // v3: renderMarkdown이 allowDangerousHtml로 패치된 뒤 다시 반영
  if (!(await hasMigration(client, "yeongi-9dae-chuim-photos-v3"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "9dae-chuim"]]);
    await markMigration(client, "yeongi-9dae-chuim-photos-v3");
  }

  // 창립준비모임 3편 — 40년사 PDF(장원석 일기) 기반으로 날짜·내용 갱신
  if (!(await hasMigration(client, "yeongi-taedong-changrip-pdf-v1"))) {
    await refreshArticlesFromFiles(client, [
      ["yeongi", "taedong-1-1976"],
      ["yeongi", "taedong-2-1976"],
      ["yeongi", "1977-changrip-namgang"],
    ]);
    await markMigration(client, "yeongi-taedong-changrip-pdf-v1");
  }

  // 창립준비모임 타임라인 통합 — taedong-1에 전체 타임라인 HTML, 나머지 2편 draft 처리
  if (!(await hasMigration(client, "yeongi-taedong-timeline-v1"))) {
    await refreshArticlesFromFiles(client, [
      ["yeongi", "taedong-1-1976"],
      ["yeongi", "taedong-2-1976"],
      ["yeongi", "1977-changrip-namgang"],
    ]);
    await markMigration(client, "yeongi-taedong-timeline-v1");
  }

  // 위 v1의 visibility 반영 누락 보완 — refreshArticlesFromFiles가 visibility를 같이 갱신
  if (!(await hasMigration(client, "yeongi-taedong-timeline-v2"))) {
    await refreshArticlesFromFiles(client, [
      ["yeongi", "taedong-1-1976"],
      ["yeongi", "taedong-2-1976"],
      ["yeongi", "1977-changrip-namgang"],
    ]);
    await markMigration(client, "yeongi-taedong-timeline-v2");
  }

  // taedong-2, changrip-namgang hidden=1(draft) 직접 설정 — v2에서 hidden 처리 누락 보완
  if (!(await hasMigration(client, "yeongi-taedong-timeline-v3"))) {
    await client.batch([
      {
        sql: `UPDATE articles SET hidden = 1 WHERE chapter = 'yeongi' AND slug = 'taedong-2-1976'`,
        args: [],
      },
      {
        sql: `UPDATE articles SET hidden = 1 WHERE chapter = 'yeongi' AND slug = '1977-changrip-namgang'`,
        args: [],
      },
    ]);
    await markMigration(client, "yeongi-taedong-timeline-v3");
  }

  // 1st-hgkim-01 본문 갱신 — 사진 프로필 카드 + 영가문화 표지 정보(21주년, 편집위원회, 출판사)
  if (!(await hasMigration(client, "yeongi-1st-hgkim-refresh-v1"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "1st-hgkim-01"]]);
    await markMigration(client, "yeongi-1st-hgkim-refresh-v1");
  }

  // 시니어 가독성 — taedong·hgkim 폰트 대폭 확대(15→18px 등)
  if (!(await hasMigration(client, "yeongi-font-enlarge-v1"))) {
    await refreshArticlesFromFiles(client, [
      ["yeongi", "taedong-1-1976"],
      ["yeongi", "1st-hgkim-01"],
    ]);
    await markMigration(client, "yeongi-font-enlarge-v1");
  }

  // 1st-hgkim-01 프로필 카드 줄 맞춤 — photo-frame wrapper 로 사진·카드 동일 높이
  if (!(await hasMigration(client, "yeongi-hgkim-profile-align-v3"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "1st-hgkim-01"]]);
    await markMigration(client, "yeongi-hgkim-profile-align-v3");
  }

  // 1st-hgkim-01 프로필 카드 — 사진 aspect-ratio 고정, 카드 높이 사진에 맞춤
  if (!(await hasMigration(client, "yeongi-hgkim-profile-align-v4"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "1st-hgkim-01"]]);
    await markMigration(client, "yeongi-hgkim-profile-align-v4");
  }

  // 1st-hgkim-01 프로필 카드 — min-height로 카드가 사진보다 길면 아래로 확장
  if (!(await hasMigration(client, "yeongi-hgkim-profile-align-v5"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "1st-hgkim-01"]]);
    await markMigration(client, "yeongi-hgkim-profile-align-v5");
  }

  // 1st-hgkim-01 프로필 사진 — position:absolute/inset:0 으로 프레임 꽉 채움
  if (!(await hasMigration(client, "yeongi-hgkim-profile-align-v6"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "1st-hgkim-01"]]);
    await markMigration(client, "yeongi-hgkim-profile-align-v6");
  }

  // 1st-hgkim-01 프로필 사진 — display:grid 로 img 자동 stretch
  if (!(await hasMigration(client, "yeongi-hgkim-profile-align-v7"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "1st-hgkim-01"]]);
    await markMigration(client, "yeongi-hgkim-profile-align-v7");
  }

  // 1st-hgkim-01 프로필 사진 — object-position center 20% (상단 흰 여백 제거)
  if (!(await hasMigration(client, "yeongi-hgkim-profile-align-v8"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "1st-hgkim-01"]]);
    await markMigration(client, "yeongi-hgkim-profile-align-v8");
  }
  // 1st-hgkim-01 프로필 카드 — OS 다크모드 미디어쿼리 제거, 사이트 토글([data-theme="dark"])만 사용
  if (!(await hasMigration(client, "yeongi-hgkim-profile-align-v9"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "1st-hgkim-01"]]);
    await markMigration(client, "yeongi-hgkim-profile-align-v9");
  }
  // 1st-hgkim-01 프로필 사진 — object-position center 40% (상단 여백 추가 제거)
  if (!(await hasMigration(client, "yeongi-hgkim-profile-align-v10"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "1st-hgkim-01"]]);
    await markMigration(client, "yeongi-hgkim-profile-align-v10");
  }
  // 1st-hgkim-01 프로필 사진 — object-position center 60%
  if (!(await hasMigration(client, "yeongi-hgkim-profile-align-v11"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "1st-hgkim-01"]]);
    await markMigration(client, "yeongi-hgkim-profile-align-v11");
  }
  // 1st-hgkim-01 프로필 프레임 180px 확대 + 사진 상단 흰 여백 제거 크롭
  if (!(await hasMigration(client, "yeongi-hgkim-profile-align-v12"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "1st-hgkim-01"]]);
    await markMigration(client, "yeongi-hgkim-profile-align-v12");
  }
  // taedong-1-1976 카드 다크모드 — OS 미디어쿼리 제거, 사이트 토글([data-theme="dark"])만 사용
  if (!(await hasMigration(client, "yeongi-taedong-darkmode-fix-v1"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "taedong-1-1976"]]);
    await markMigration(client, "yeongi-taedong-darkmode-fix-v1");
  }
  // 1st-hgkim-01 프로필 사진 — 프레임 박스 제거, img 직접 삽입 (160px)
  if (!(await hasMigration(client, "yeongi-hgkim-profile-align-v13"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "1st-hgkim-01"]]);
    await markMigration(client, "yeongi-hgkim-profile-align-v13");
  }
  // 1st-hgkim-01 프로필 사진 — border-radius 8px + 원본 480×640 복원
  if (!(await hasMigration(client, "yeongi-hgkim-profile-align-v14"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "1st-hgkim-01"]]);
    await markMigration(client, "yeongi-hgkim-profile-align-v14");
  }
  // 1st-hgkim-01 프로필 사진 — margin:0 으로 prose margin-top 제거 (상단 정렬)
  if (!(await hasMigration(client, "yeongi-hgkim-profile-align-v15"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "1st-hgkim-01"]]);
    await markMigration(client, "yeongi-hgkim-profile-align-v15");
  }
  // 2~9대 회장 프로필 페이지 신규 추가 — v1 은 UPDATE 만 해서 행이 생기지 않았다
  if (!(await hasMigration(client, "yeongi-presidents-profiles-v2"))) {
    await restoreArticlesFromFiles(client, [
      ["yeongi", "2nd-mkryu-01"],
      ["yeongi", "3rd-ctgeum-01"],
      ["yeongi", "4th-djheo-01"],
      ["yeongi", "5th-jmryu-01"],
      ["yeongi", "6th-bgkim-01"],
      ["yeongi", "7th-dgkim-01"],
      ["yeongi", "8th-sbmoon-01"],
      ["yeongi", "9th-dspak-01"],
    ]);
    await markMigration(client, "yeongi-presidents-profiles-v2");
  }
  // 2~9대 회장 페이지 — 원고에 없는 꼬리표('임기 중'·'임기'·'○대 회장')를 걷어낸다
  if (!(await hasMigration(client, "yeongi-presidents-profiles-v3"))) {
    await refreshArticlesFromFiles(client, [
      ["yeongi", "2nd-mkryu-01"],
      ["yeongi", "3rd-ctgeum-01"],
      ["yeongi", "4th-djheo-01"],
      ["yeongi", "5th-jmryu-01"],
      ["yeongi", "6th-bgkim-01"],
      ["yeongi", "7th-dgkim-01"],
      ["yeongi", "8th-sbmoon-01"],
      ["yeongi", "9th-dspak-01"],
    ]);
    await markMigration(client, "yeongi-presidents-profiles-v3");
  }
  // 2~9대 회장 — 같은 제목의 예전 글(2dae-hoejang-sidae, 3dae~9dae-chuim)에 카드 디자인을 입히고
  // 중복으로 생긴 *-01 8편은 내린다(회장별 검색·기존 링크가 예전 주소를 가리킨다)
  if (!(await hasMigration(client, "yeongi-presidents-profiles-v4"))) {
    await refreshArticlesFromFiles(client, [
      ["yeongi", "2dae-hoejang-sidae"],
      ["yeongi", "3dae-chuim"],
      ["yeongi", "4dae-chuim"],
      ["yeongi", "5dae-chuim"],
      ["yeongi", "6dae-chuim"],
      ["yeongi", "7dae-chuim"],
      ["yeongi", "8dae-chuim"],
      ["yeongi", "9dae-chuim"],
    ]);
    for (const slug of [
      "2nd-mkryu-01",
      "3rd-ctgeum-01",
      "4th-djheo-01",
      "5th-jmryu-01",
      "6th-bgkim-01",
      "7th-dgkim-01",
      "8th-sbmoon-01",
      "9th-dspak-01",
    ]) {
      await client.execute({
        sql: `DELETE FROM article_tags
              WHERE article_id = (SELECT id FROM articles WHERE chapter = ? AND slug = ?)`,
        args: ["yeongi", slug],
      });
      await client.execute({
        sql: "DELETE FROM articles WHERE chapter = ? AND slug = ?",
        args: ["yeongi", slug],
      });
    }
    await markMigration(client, "yeongi-presidents-profiles-v4");
  }
  // 1~9대 회장 — 본문 <style> 을 globals.css(ygpr-*)로 옮겨 편집기 저장에도 틀이 남게 한다.
  // 2대는 편집기 저장으로 틀이 깨진 본문을 되돌리면서 그때 넣은 2002 신년하례회 사진을 같은 자리에 둔다.
  if (!(await hasMigration(client, "yeongi-presidents-editor-safe-v1"))) {
    await refreshArticlesFromFiles(client, [
      ["yeongi", "1st-hgkim-01"],
      ["yeongi", "2dae-hoejang-sidae"],
      ["yeongi", "3dae-chuim"],
      ["yeongi", "4dae-chuim"],
      ["yeongi", "5dae-chuim"],
      ["yeongi", "6dae-chuim"],
      ["yeongi", "7dae-chuim"],
      ["yeongi", "8dae-chuim"],
      ["yeongi", "9dae-chuim"],
    ]);
    await markMigration(client, "yeongi-presidents-editor-safe-v1");
  }
  // 1대 — 배포 전 열어 둔 예전 편집기로 저장해 틀이 깨진 본문 복구, 그때 넣은 『그단새 스무해가』 표지는 같은 자리에 유지
  if (!(await hasMigration(client, "yeongi-hgkim-editor-restore-v1"))) {
    await refreshArticlesFromFiles(client, [["yeongi", "1st-hgkim-01"]]);
    await markMigration(client, "yeongi-hgkim-editor-restore-v1");
  }
  // 기고 정리 (2026-11-22) — ① 원문 없이 요약·목차만 있는 글 20편 비공개(삭제 아님, 집무실에서 다시 공개 가능).
  // 원본 파일도 visibility: draft 로 맞춰 두어 파일 다시 읽기(refresh)가 되살리지 않는다.
  // ② 대표 이미지가 비어 있고 본문에 사진이 있는 글은 본문 첫 사진을 대표 이미지로.
  if (!(await hasMigration(client, "geul-tidy-2026-11-v1"))) {
    const thin = [
      "hoebo-9-4-hoewon-dongjeong", "hoebo-9-5-hoewon-dongjeong", "hoebo-9-4-myeongye-hoewon",
      "hoebo-9-5-im-daesik-munhwawon", "hoebo-9-4-saturi-bumonim", "hoebo-9-4-jang-wonseok-sarangbang",
      "hoebo-9-4-iy-saryong-seoae", "hoebo-9-5-singan-hwang-hyeondeuk", "hoebo-9-4-iy-saryong-100junyeon",
      "hoebo-9-5-ryu-pilho-toigye", "hoebo-9-4-lee-sang-hyeok-eomma", "hoebo-9-5-kim-eun-han-cheongnyeon",
      "hoebo-8-13-andong-saturi-yeoga", "hoebo-8-11-andong-chunchu-mosk-yeon",
      "hoebo-8-13-keum-gyeongsu-andong-nongsanmul", "hoebo-9-2-andong-sanbul-ihu-jaegeon",
      "hoebo-8-11-glil-bae-chul", "hoebo-8-13-bittweo-jin-gachigwan", "hoebo-9-4-kemu-gyeongsu-baljaeon",
      "hoebo-8-8-kim-yeongsik-kwon-yeongsik-interview",
    ];
    await client.execute({
      sql: `UPDATE articles SET hidden = 1, updated_at = CURRENT_TIMESTAMP
            WHERE chapter = 'geul' AND slug IN (${thin.map(() => "?").join(",")})`,
      args: thin,
    });
    const noCover = await client.execute(
      `SELECT id, body FROM articles WHERE chapter = 'geul' AND (cover IS NULL OR cover = '')`
    );
    for (const row of noCover.rows) {
      const src = String(row.body).match(/<img\b[^>]*\bsrc="([^"]+)"/)?.[1] ?? String(row.body).match(/!\[[^\]]*\]\(([^)\s]+)/)?.[1];
      if (!src) continue;
      await client.execute({
        sql: `UPDATE articles SET cover = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        args: [src, Number(row.id)],
      });
    }
    await markMigration(client, "geul-tidy-2026-11-v1");
  }
  // 자취 정리 (2026-11-23) — 영가회와 직접 관련 없는 안동·예천 지역 뉴스를 향(鄕)으로 옮긴다.
  // 본문·공개 상태는 그대로 두고 장만 바꾼다. 옛 주소는 lib/moved-articles.ts 로 새 주소에 넘긴다.
  if (!(await hasMigration(client, "jachui-to-hyang-2026-11-v1"))) {
    for (const slug of JACHUI_TO_HYANG_2026_11) {
      await client.execute({
        sql: `UPDATE OR IGNORE articles SET chapter = 'hyang', updated_at = CURRENT_TIMESTAMP
              WHERE chapter = 'jachui' AND slug = ?`,
        args: [slug],
      });
      await client.execute({
        sql: `UPDATE OR IGNORE seeded_deletions SET chapter = 'hyang' WHERE chapter = 'jachui' AND slug = ?`,
        args: [slug],
      });
    }
    await markMigration(client, "jachui-to-hyang-2026-11-v1");
  }
  // 자취 정리 ② (2026-11-23) — 《영가회보》 8-11~9-5호 영가회·회원 기사를 지면 원문으로 복원하고(요약글 대체),
  // 《40년사》에서 행사 장에 없던 회원 취임 축하·방문·화보 기록을 자취 새 글로. 무이산 탐방은 행사 장.
  // from 이 있는 글은 그 장의 같은 slug 행을 옮긴 것(옛 주소는 lib/moved-articles.ts 가 넘긴다).
  if (!(await hasMigration(client, "jachui-restore-2026-11-v1"))) {
    const items: [string, string, string | null][] = [
      ["jachui", "jachui-1999-geum-changtae-joongang", null],
      ["jachui", "jachui-2001-kwon-jeongdal-jayu", null],
      ["jachui", "jachui-2002-kim-gwangrim-teukheo", null],
      ["jachui", "jachui-2002-lee-yutaek-kim-hwidong", null],
      ["jachui", "jachui-2002-pungsan-angang", null],
      ["jachui", "jachui-2004-lee-huibeom-sanjabu", null],
      ["jachui", "jachui-2008-uljin-wonjaryeok", null],
      ["jachui", "jachui-2013-andong-nal", null],
      ["jachui", "jachui-2016-gyeongbuk-sincheongsa", null],
      ["jachui", "jachui-2018-40nyeonsa-pyeonchan", null],
      ["jachui", "jachui-2018-bakyakhoe-academy", null],
      ["jachui", "jachui-geum-changtae-bangbuk", null],
      ["jachui", "jachui-geum-changtae-godae-gyeongjein", null],
      ["jachui", "jachui-jaegyeong-9gaegyo-hwabo", null],
      ["jachui", "jachui-jaegyeong-hyangwoohoe-hwabo", null],
      ["jachui", "hoebo-8-11-hoewon-dongjeong", null],
      ["jachui", "hoebo-8-11-kwon-jeongdal-interview", null],
      ["jachui", "hoebo-8-11-lee-huibeom-bimangnok", null],
      ["jachui", "hoebo-8-11-wonro-hoewon-gandam", "moim"],
      ["jachui", "hoebo-8-11-yeongga-sosik", null],
      ["jachui", "hoebo-8-12-hoewon-dongjeong", null],
      ["jachui", "hoebo-8-12-lee-jonghun-wonjeon", null],
      ["jachui", "hoebo-8-12-yeongga-sosik", null],
      ["jachui", "hoebo-8-13-2024-munhwasang-seonhaengsang", null],
      ["jachui", "hoebo-8-13-2024-wonro-gandam", "moim"],
      ["jachui", "hoebo-8-13-cheongyangsan-meok-but", "geul"],
      ["jachui", "hoebo-8-13-eulsa-saehae-hwiho", null],
      ["jachui", "hoebo-8-13-heungkuk-50nyeon", null],
      ["jachui", "hoebo-8-13-hoewon-dongjeong-musical-jingyo", null],
      ["jachui", "hoebo-8-13-jeonggi-chonghoe-yego", "moim"],
      ["jachui", "hoebo-8-13-yeongga-sosik", null],
      ["jachui", "hoebo-9-1-bak-daeseop-9dae", null],
      ["jachui", "hoebo-9-1-beopin-jagchu", null],
      ["jachui", "hoebo-9-1-cheongyangsan-ha", "geul"],
      ["jachui", "hoebo-9-1-ecopapa", null],
      ["jachui", "hoebo-9-1-hoewon-dongjeong", null],
      ["jachui", "hoebo-9-1-sanbul-seongkeum", null],
      ["jachui", "hoebo-9-1-yeongga-sosik", null],
      ["jachui", "hoebo-9-1-yeongga-tambang-hanil-gi", null],
      ["jachui", "hoebo-9-2-3eok-8000-jeondal", null],
      ["jachui", "hoebo-9-2-buhoejang-4myeong", null],
      ["jachui", "hoebo-9-2-hoewon-dongjeong", null],
      ["jachui", "hoebo-9-2-lee-daehyeong-network", null],
      ["jachui", "hoebo-9-2-sanbul-geukbok-hanmaeum", null],
      ["jachui", "hoebo-9-2-yeongga-sosik", null],
      ["jachui", "hoebo-9-3-48nyeon-beopinhwa", null],
      ["jachui", "hoebo-9-3-donghoon-50nyeon", null],
      ["jachui", "hoebo-9-3-hoewon-jarang-kim-gwangsoo", null],
      ["jachui", "hoebo-9-3-wonro-gandam", null],
      ["jachui", "hoebo-9-3-yeongga-sosik-saechulbal", null],
      ["jachui", "hoebo-9-3-yeongga-sosik", null],
      ["jachui", "hoebo-9-4-andong-myeongga-kimchi", null],
      ["jachui", "hoebo-9-4-bak-daeseop-sinnyeonsa", "geul"],
      ["jachui", "hoebo-9-4-gilju-yoyang", null],
      ["jachui", "hoebo-9-4-hoewon-dongjeong", "geul"],
      ["jachui", "hoebo-9-4-jang-wonseok-sarangbang", "geul"],
      ["jachui", "hoebo-9-4-moms-career", null],
      ["jachui", "hoebo-9-4-myeongye-hoewon", "geul"],
      ["jachui", "hoebo-9-4-promatch-korea", null],
      ["jachui", "hoebo-9-4-wonro-gandam", null],
      ["jachui", "hoebo-9-4-yeongga-sosik", null],
      ["jachui", "seohwa-lee-dongik", null],
      ["jachui", "hoebo-9-5-1cha-isahoe", "moim"],
      ["jachui", "hoebo-9-5-bundang-moim", "moim"],
      ["jachui", "hoebo-9-5-haseum", null],
      ["jachui", "hoebo-9-5-hoewon-dongjeong", "geul"],
      ["jachui", "hoebo-9-5-im-daesik-munhwawon", "geul"],
      ["jachui", "hoebo-9-5-max-gyoyuk", null],
      ["jachui", "hoebo-9-5-movi-mochaseobiseu", null],
      ["moim", "hoebo-9-5-mui-san-bonghang", null],
      ["jachui", "hoebo-9-5-pungan", null],
      ["jachui", "hoebo-9-5-ryu-pilho-toigye", "geul"],
      ["jachui", "hoebo-9-5-wonro-gandam", "moim"],
      ["jachui", "hoebo-9-5-yeongga-cheongnyeon-chulbeom", "moim"],
      ["jachui", "hoebo-9-5-yeongga-sosik", null],
    ];
    // 한 편씩 끝날 때마다 표시해 두어, 빌드가 중간에 끊겨도 다음 시도는 남은 글부터 한다.
    for (const [chapter, slug, from] of items) {
      const key = `jachui-restore-2026-11-v1:${chapter}/${slug}`;
      if (await hasMigration(client, key)) continue;
      await syncArticleFromFile(client, chapter, slug, from ?? undefined);
      await markMigration(client, key);
    }
    const hide: [string, string][] = [
      ["geul", "hoebo-9-1-bak-daeseop-9dae"],
      ["geul", "hoebo-9-1-beopin-jagchu"],
      ["geul", "hoebo-9-1-sanbul-seongkeum"],
      ["geul", "hoebo-9-1-yeongga-sosik"],
      ["geul", "hoebo-9-1-yeongga-tambang-hanil-gi"],
      ["jachui", "hoebo-9-3-sanbul-teukbeopbeop"],
      ["jachui", "hoebo-9-3-soju-jjimdak-hanil"],
    ];
    for (const [chapter, slug] of hide) {
      await client.execute({ sql: "UPDATE articles SET hidden = 1, updated_at = CURRENT_TIMESTAMP WHERE chapter = ? AND slug = ?", args: [chapter, slug] });
    }
    await markMigration(client, "jachui-restore-2026-11-v1");
  }
  // 기고 '알맹이' 채우기 (2026-11-24) — 사용자가 제목에 '----알맹이----'를 붙여 둔 기고문 37편을
  // 《영가회보》 8-11~9-5호 지면·《40년사》 책 그대로 다시 옮기고(필자·제목 정정, 사진·대표 이미지),
  // 제목의 '알맹이' 표시는 파일 제목으로 덮어 없앤다.
  if (!(await hasMigration(client, "geul-almaeng-2026-11-v1"))) {
    const slugs = [
      "geul-andong-brand", "geul-saibi-noblesse", "geul-saraganeun-geosida", "geul-ungbu-eoneo", "geul-yangtaek-eumtaek",
      "hoebo-8-11-20segi-andong-ha", "hoebo-8-11-andong-chunchu-mosk-yeon", "hoebo-8-11-chunwoo-sewi", "hoebo-8-11-glil-bae-chul",
      "hoebo-8-11-ham-eunchang-daebeopwon", "hoebo-8-11-saeae-chumo-munhwajae", "hoebo-8-11-toigye-hyeonpan-2", "hoebo-8-11-yecheon-bongwhang",
      "hoebo-8-12-andong-chunchu-bukpung", "hoebo-8-12-andong-kim-myeongmunjip", "hoebo-8-12-hwang-mansu-jedohwa",
      "hoebo-8-12-kim-jasook-jibang-somyeol", "hoebo-8-12-lee-huibeom-gukje-jilseo", "hoebo-8-12-yeoneo-bonneung",
      "hoebo-8-13-andong-chunchu-gulgomanju", "hoebo-8-13-boicha-haengbok", "hoebo-8-13-keum-gyeongsu-andong-nongsanmul",
      "hoebo-8-13-kim-gwangho-gyoman", "hoebo-8-13-leeyuksa-baekma-chooin",
      "hoebo-9-2-andong-sanbul-ihu-jaegeon", "hoebo-9-2-kim-jisook-namgin-geot", "hoebo-9-2-lee-ilyeong-gongjun", "hoebo-9-2-seoyunhui-yesul-misul",
      "hoebo-9-3-andong-chunchu-cheoldo-yukro", "hoebo-9-3-andong-gije-myoje", "hoebo-9-3-jeontong-bareu-ihae", "hoebo-9-3-kwon-minyeong-uidae",
      "hoebo-9-5-bukbukwon-simjang", "hoebo-9-5-jinyeo-jeungyeo", "hoebo-9-5-nongji-jeongchaek-iyong-sang", "hoebo-9-5-nosa-sangsikjeok-ihae",
      "hoebo-9-5-toigye-mui-san-tambang-sang",
    ];
    for (const slug of slugs) await syncArticleFromFile(client, "geul", slug);
    await markMigration(client, "geul-almaeng-2026-11-v1");
  }
  // 대표 이미지 채우기 (2026-11-24 요청) — 대표 이미지가 비어 있고 본문에 사진이 있는 글은
  // 본문의 첫 사진을 대표 이미지로 넣는다. 본문에 사진이 없는 글은 그대로 두고,
  // 집무실 글 관리에서 '사진 란에서 고르기'로 지정한다.
  if (!(await hasMigration(client, "cover-from-body-2026-11-v1"))) {
    const { firstBodyImage } = await import("./cover-from-body");
    const rows = await client.execute(
      "SELECT id, body FROM articles WHERE cover IS NULL OR TRIM(cover) = ''"
    );
    for (const r of rows.rows) {
      const src = firstBodyImage(String(r.body ?? ""));
      if (!src) continue;
      await client.execute({
        sql: "UPDATE articles SET cover = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND (cover IS NULL OR TRIM(cover) = '')",
        args: [src, Number(r.id)],
      });
    }
    await markMigration(client, "cover-from-body-2026-11-v1");
  }
  // 행사 글에 《영가회 40년사》 사진 넣기 (2026-11-26 요청) — 사진이 없던 행사 글에, 글 끝 출처의
  // 40년사 쪽(과 화보)에서 오려 낸 그 행사 사진을 본문 첫 소제목 앞에 넣는다. 캡션은 책에 찍힌
  // 글자만(없으면 캡션 없음). 운영에서 제목 등을 손본 글이라 파일로 덮지 않고 사진만 끼워 넣는다.
  // 이미 그 사진이 본문에 있으면 건너뛰고, 대표 이미지는 비어 있을 때만 첫 사진으로 채운다.
  if (!(await hasMigration(client, "moim-40y-photos-2026-11-v1"))) {
    const { MOIM_40Y_PHOTOS } = await import("./moim40-photos");
    for (const [slug, photos] of Object.entries(MOIM_40Y_PHOTOS)) {
      if (photos.length === 0) continue;
      const r = await client.execute({
        sql: "SELECT id, body, cover FROM articles WHERE chapter = 'moim' AND slug = ?",
        args: [slug],
      });
      const row = r.rows[0];
      if (!row) continue;
      let body = String(row.body ?? "");
      if (!body.includes(photos[0].src)) {
        const md = photos
          .map(
            (p) =>
              `![${(p.caption ?? "").replace(/[[\]]/g, "")}](${p.src})` +
              (p.caption ? `\n*${p.caption.replace(/\*/g, "\\*")}*` : "")
          )
          .join("\n\n");
        if (looksLikeHTML(body) || body.trim() === "") {
          const block = await renderMarkdown(md);
          const at = body.search(/<h2\b/i);
          body = at >= 0 ? `${body.slice(0, at)}${block}\n${body.slice(at)}` : `${block}\n${body}`;
        } else {
          const at = body.search(/^## /m);
          body = at >= 0 ? `${body.slice(0, at)}${md}\n\n${body.slice(at)}` : `${md}\n\n${body}`;
        }
      }
      const cover = String(row.cover ?? "").trim() || photos[0].src;
      await client.execute({
        sql: "UPDATE articles SET body = ?, cover = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        args: [body, cover, Number(row.id)],
      });
    }
    await markMigration(client, "moim-40y-photos-2026-11-v1");
  }
  // 영가회보 9-7호 (2026년 가을호, 2026-11-26) — eBook 으로만 올라 있던 호를 지면 원문으로:
  // 행사 6건(1면 국회 영가포럼은 관련기사 6·7면까지)·기고 6건.
  if (!(await hasMigration(client, "hoebo-9-7-restore-v1"))) {
    await restoreArticlesFromFiles(client, [
      ["moim", "hoebo-9-7-yeongga-forum-gukhoe-goryeo"],
      ["moim", "hoebo-9-7-myeongye-jeondang"],
      ["moim", "hoebo-9-7-changrip-50junyeon-junbi"],
      ["moim", "hoebo-9-7-myeongye-hoewon-wichok"],
      ["moim", "hoebo-9-7-wonro-gandam-forum-7cha"],
      ["moim", "hoebo-9-7-kwon-inso-gamsapae"],
      ["geul", "hoebo-9-7-suchul-1jo-dalleo"],
      ["geul", "hoebo-9-7-andong-gwangwang-gyeongjaengnyeok"],
      ["geul", "hoebo-9-7-andong-chunchu-gapsul-suhae"],
      ["geul", "hoebo-9-7-robot-gyeongheom"],
      ["geul", "hoebo-9-7-uiseong-kimssi"],
      ["geul", "hoebo-9-7-semu-yangdo-janggigeoju"],
    ]);
    await markMigration(client, "hoebo-9-7-restore-v1");
  }
  // 3차 역대회장 간담회 (2026-11-24) — 자료실 〈2026-3차 역대회장간담회〉 첨부 PDF 를 행사 글로.
  if (!(await hasMigration(client, "yeokdae-hoejang-3cha-2026-v1"))) {
    await restoreArticlesFromFiles(client, [["moim", "9dae-2026-yeokdae-hoejang-3cha"]]);
    await markMigration(client, "yeokdae-hoejang-3cha-2026-v1");
  }
  // 연혁 역대 회장 글 (2026-11-26 요청) — 9대 글처럼 카드(ygpr-card) 맨 앞 제목 줄을 문단(p)에서 H2 로.
  // 글자는 그대로 두고 태그만 바꾼다. 운영에서 손본 본문이라 파일이 아닌 DB 본문을 고친다.
  if (!(await hasMigration(client, "yeongi-card-title-h2-2026-11-v1"))) {
    const slugs = [
      "2dae-hoejang-sidae", "3dae-chuim", "4dae-chuim", "5dae-chuim",
      "6dae-chuim", "7dae-chuim", "8dae-chuim",
    ];
    for (const slug of slugs) {
      const r = await client.execute({
        sql: "SELECT id, body FROM articles WHERE chapter = 'yeongi' AND slug = ?",
        args: [slug],
      });
      const row = r.rows[0];
      if (!row) continue;
      const body = String(row.body ?? "");
      const next = body.replace(
        /(<div class="ygpr-card">\s*)<p>([\s\S]*?)<\/p>/g,
        (_m, open: string, inner: string) => `${open}<h2>${inner}</h2>`
      );
      if (next !== body) {
        await client.execute({
          sql: "UPDATE articles SET body = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
          args: [next, Number(row.id)],
        });
      }
    }
    await markMigration(client, "yeongi-card-title-h2-2026-11-v1");
  }
  // 기고 — 지면 두 꼭지를 한 글로 묶었던 5편을 꼭지별로 나눈다 (2026-11-26 요청, 목록 번호 146·147·135·130·78).
  // 원래 글은 앞 꼭지만 남기고(파일대로 덮음), 뒤 꼭지는 새 글로 넣는다. 본문 글자는 그대로.
  if (!(await hasMigration(client, "geul-split-2026-11-v1"))) {
    for (const slug of [
      "hoebo-9-2-seoyunhui-yesul-misul",
      "hoebo-9-2-lee-ilyeong-gongjun",
      "hoebo-8-13-keum-gyeongsu-andong-nongsanmul",
      "hoebo-8-12-kim-jasook-jibang-somyeol",
      "hoebo-8-6-bom-yeokdong-baeksu-tetbat",
    ]) {
      await syncArticleFromFile(client, "geul", slug);
    }
    await restoreArticlesFromFiles(client, [
      ["geul", "hoebo-9-2-andong-jangssi"],
      ["geul", "hoebo-9-2-haengpa-yeongjeon"],
      ["geul", "hoebo-8-13-eonchong-yecheon"],
      ["geul", "hoebo-8-12-kkolgap"],
      ["geul", "hoebo-8-6-baeksu-tetbat"],
    ]);
    await markMigration(client, "geul-split-2026-11-v1");
  }
  // 행사 — 영가회 발전 유공 회원 방문 감사패 전달 (2026-11-24, 사용자가 준 글·사진 그대로)
  if (!(await hasMigration(client, "yugong-gamsapae-2026-11-v1"))) {
    await restoreArticlesFromFiles(client, [["moim", "9dae-2026-yugong-hoewon-gamsapae"]]);
    await markMigration(client, "yugong-gamsapae-2026-11-v1");
  }
  // 기고 손질 (2026-11-27 요청) — ① 두 꼭지를 한 글로 묶었던 3편(목록 157·156·153)을 꼭지별로 나눔
  // ② 149번 필자 직함 ③ 8-6호 7면 두 글(77·71)의 필자 사진이 서로 바뀌어 있던 것 바로잡음
  // ④ 출처가 빠진 68편에 출처 덧붙임 ⑤ 제목에 적어 두신 '------(40년사 NNN쪽)' 표시는 출처로 옮기고 지움.
  // 운영에서 손본 글이 많아 ①의 3편 말고는 파일로 덮지 않고 해당 칸만 고친다.
  if (!(await hasMigration(client, "geul-fix-2026-11-27-v1"))) {
    // ① 원래 글은 앞 꼭지만 남기고(파일대로 덮음), 뒤 꼭지는 새 글로 넣는다. 본문 글자는 그대로.
    for (const slug of [
      "hoebo-9-3-andong-chunchu-cheoldo-yukro",
      "hoebo-9-3-jeontong-bareu-ihae",
      "hoebo-9-2-kim-jisook-namgin-geot",
    ]) {
      await syncArticleFromFile(client, "geul", slug);
    }
    await restoreArticlesFromFiles(client, [
      ["geul", "hoebo-9-3-andong-chunchu-9-cheoldo-yukro"],
      ["geul", "hoebo-9-3-andong-sangnak-kimssi"],
      ["geul", "hoebo-9-2-gwanse-jeonjaeng"],
    ]);
    // ② 김병일 도산서원 원장 겸 선비문화수련원 이사장
    await client.execute({
      sql: `UPDATE articles SET subtitle = ?, updated_at = CURRENT_TIMESTAMP
            WHERE chapter = 'geul' AND slug = 'hoebo-9-2-haengpa-yeongjeon'
              AND (subtitle IS NULL OR subtitle NOT LIKE '%도산서원 원장%')`,
      args: ["김병일 도산서원 원장 겸 선비문화수련원 이사장 · 《영가회보》 9-2호 11면"],
    });
    // ③ 지면: 류을하 = 안경 쓴 사진(p07-2), 정윤호 = p07-1. 본문·대표 이미지·갤러리 이름표를 맞바꾼다.
    const P1 = "/archive-photos/hoebo/8-6/p07-1.webp";
    const P2 = "/archive-photos/hoebo/8-6/p07-2.webp";
    for (const [slug, from, to] of [
      ["hoebo-8-6-yeongga-saramdeul-6-lee-jeongseok", P2, P1],
      ["hoebo-8-6-andong-seupsok-sejo-seongjong", P1, P2],
    ]) {
      await client.execute({
        sql: `UPDATE articles SET body = REPLACE(body, ?, ?), cover = REPLACE(cover, ?, ?), updated_at = CURRENT_TIMESTAMP
              WHERE chapter = 'geul' AND slug = ?`,
        args: [from, to, from, to, slug],
      });
    }
    await client.execute({ sql: "UPDATE photos SET title = ? WHERE image_url = ?", args: ["정윤호 전 안동MBC 보도국장", P1] });
    await client.execute({ sql: "UPDATE photos SET title = ? WHERE image_url = ?", args: ["류을하 서애기념사업회 사무국장", P2] });
    // ④ 부제 끝에 출처를 덧붙인다 — 이미 출처가 든 부제는 건드리지 않는다.
    const { GEUL_SOURCES } = await import("./geul-sources");
    for (const [slug, source] of GEUL_SOURCES) {
      await client.execute({
        sql: `UPDATE articles
              SET subtitle = CASE WHEN subtitle IS NULL OR TRIM(subtitle) = '' THEN ? ELSE subtitle || ' · ' || ? END,
                  updated_at = CURRENT_TIMESTAMP
              WHERE chapter = 'geul' AND slug = ?
                AND (subtitle IS NULL OR (subtitle NOT LIKE '%영가회보%' AND subtitle NOT LIKE '%40년사%'))`,
        args: [source, source, slug],
      });
    }
    // 김원 〈내가 만난 은사 두 분〉은 책 348쪽까지 이어진다 — 편집실 안내의 쪽도 맞춘다.
    await client.execute({
      sql: `UPDATE articles SET body = REPLACE(body, '345~347쪽', '345~348쪽'), updated_at = CURRENT_TIMESTAMP
            WHERE chapter = 'geul' AND slug = 'geul-eunsa-dubun'`,
      args: [],
    });
    // ⑤ "아! 그날이 오면------(40년사 408쪽)" → "아! 그날이 오면"
    await client.execute({
      sql: `UPDATE articles
            SET title = RTRIM(SUBSTR(title, 1, INSTR(title, '(40년사') - 1), '- '), updated_at = CURRENT_TIMESTAMP
            WHERE chapter = 'geul' AND slug IN ('geul-geunariomyeon', 'geul-dongnipundong', 'geul-andong-hyanggi')
              AND INSTR(title, '(40년사') > 1`,
      args: [],
    });
    await markMigration(client, "geul-fix-2026-11-27-v1");
  }

  // 기고 — 같은 필자 얼굴이 되풀이되던 대표 이미지 19편을 Unsplash 무료 사진으로(2026-11-28 요청).
  // 대표 이미지(cover)만 바꾸고 본문의 필자 사진은 그대로 둔다. 집무실에서 이미 바꾼 cover 는 건드리지 않는다.
  if (!(await hasMigration(client, "geul-cover-unsplash-2026-11-28-v1"))) {
    const { GEUL_COVER_SWAPS } = await import("./geul-covers");
    for (const [slug, from, to] of GEUL_COVER_SWAPS) {
      await client.execute({
        sql: `UPDATE articles SET cover = ?, updated_at = CURRENT_TIMESTAMP
              WHERE chapter = 'geul' AND slug = ? AND cover = ?`,
        args: [to, slug, from],
      });
    }
    await markMigration(client, "geul-cover-unsplash-2026-11-28-v1");
  }
  if (!(await hasMigration(client, "geul-cover-unsplash-2026-11-28-v2"))) {
    const { GEUL_COVER_SWAPS_2 } = await import("./geul-covers");
    for (const [slug, from, to] of GEUL_COVER_SWAPS_2) {
      await client.execute({
        sql: `UPDATE articles SET cover = ?, updated_at = CURRENT_TIMESTAMP
              WHERE chapter = 'geul' AND slug = ? AND cover = ?`,
        args: [to, slug, from],
      });
    }
    await markMigration(client, "geul-cover-unsplash-2026-11-28-v2");
  }

  // 연혁 (2026-12-02 요청) — 『영가회보』 발간 재개 글(hoebo-buhwal-2022)을 8대 문상부 회장 글의
  // '『영가회보』 발행 재개' 항목 안으로 합친다. 8대 글은 집무실에서 사진을 넣어 파일과 달라졌으므로
  // 파일로 덮어쓰지 않고, 그 항목 제목 바로 뒤에 회보 글 본문(원문 그대로)만 끼워 넣는다.
  // 옛 글은 지우지 않고 숨긴다(옛 주소는 next.config 에서 8대 글로 넘긴다).
  if (!(await hasMigration(client, "yeongi-hoebo-merge-8dae-2026-12-02-v1"))) {
    const head = "<h2>『영가회보』 발행 재개</h2>";
    const ins =
      "<ul>" +
      "<li><p>2021년 9월&lt;8-1호&gt;부터 2026년 11월 현재&lt;9-7호&gt; 발행</p></li>" +
      "<li><p>안동 관련 소식, 회원동정, 고향 정보 등의 공유로 영가회 활성화에 기여</p></li>" +
      "<li><p>코로나19로 인한 방역체제 강화로 모임이나 활동 공백 잔존</p></li>" +
      "</ul>" +
      "<p>△ 2022년 12월(8-1호)부터 매년 4회에 타블로이드판 12면 이상 발행</p>" +
      "<p>※ 2000년 9월~2004년 9월 :  연2회 9회&lt;4-2호&gt;까지 발간후,</p>" +
      "<p>2005~2011년 : 연1회 발간후 이후 10년간 발행 중단</p>" +
      "<p>※영가회보 9-7호는 ‘9대 박대섭 회장 체제에 7번째 발행했다’는 의미임</p>";
    await client.execute({
      sql: `UPDATE articles SET body = REPLACE(body, ?, ?), updated_at = CURRENT_TIMESTAMP
            WHERE chapter = 'yeongi' AND slug = '8dae-chuim'
              AND instr(body, ?) > 0 AND instr(body, '타블로이드판') = 0`,
      args: [head, head + ins, head],
    });
    for (const tag of ["발간재개", "회보부활", "타블로이드", "8-1호", "9-7호", "류준걸", "박대섭", "2022", "2020년대"]) {
      await client.execute({
        sql: `INSERT OR IGNORE INTO article_tags (article_id, tag)
              SELECT id, ? FROM articles WHERE chapter = 'yeongi' AND slug = '8dae-chuim'`,
        args: [tag],
      });
    }
    await client.execute(
      `UPDATE articles SET hidden = 1, updated_at = CURRENT_TIMESTAMP
        WHERE chapter = 'yeongi' AND slug = 'hoebo-buhwal-2022'`
    );
    await markMigration(client, "yeongi-hoebo-merge-8dae-2026-12-02-v1");
  }

  // 연혁 (2026-12-02 요청) — 9대 박대섭 회장 글에 고려문화 관련 행사 항목을 더한다.
  // 근거: 2026-4차 운영협의회 자료(제6회 영가포럼·안동고려문화선양회 발족). 참석 인원은
  // 자료(170여 명)와 회보 9-7호(200여 명)가 달라 적지 않았다. 사진은 제6회 포럼 글의 사진.
  // 8대 글과 마찬가지로 집무실 편집본을 덮어쓰지 않고 첫 항목(영가포럼 활성화) 뒤에 끼워 넣는다.
  if (!(await hasMigration(client, "yeongi-9dae-goryeo-2026-12-02-v1"))) {
    const anchor =
      '<div class="ygpr-item"><div class="ygpr-card"><h2>영가회 조직의 비영리사단법인';
    const item =
      '<div class="ygpr-item"><div class="ygpr-card">' +
      "<h2>안동 고려문화 세계화를 위한 제6회 영가포럼 개최 및 안동고려문화선양회 발족 추진</h2>" +
      "<ul>" +
      "<li><p>2026.9.10 국회의원회관 제1소회의실 · 1부 주제발표 「코리아의 시작, 안동의 고려문화 세계화」, 2부 주제발표 「2032 세계생활체육대회 유치」</p></li>" +
      "<li><p>제1소회의실 안팎에 안동 고려문화 관련 사진 전시</p></li>" +
      "<li><p>안동고려문화선양회 발족 : 2026.11.7 발기인 모임, 후속조치 추진</p></li>" +
      "</ul>" +
      '<p><a href="/archive/moim/9dae-2026-forum-6">→ 제6회 영가포럼 — 안동의 고려문화 재조명과 미래전략</a></p>' +
      "</div>" +
      '<figure data-type="image" data-align="center" data-width="full" class="article-figure align-center size-full">' +
      '<img src="https://cdn.yeongga.com/articles/mwytwzfr-ebb2a3bc8d9b.png" alt="제6회 영가포럼" align="center" width="full">' +
      "<figcaption>2026년 9월 10일 제6회 영가포럼 — 국회의원회관</figcaption></figure>" +
      "</div>";
    await client.execute({
      sql: `UPDATE articles SET body = REPLACE(body, ?, ?), updated_at = CURRENT_TIMESTAMP
            WHERE chapter = 'yeongi' AND slug = '9dae-chuim'
              AND instr(body, ?) > 0 AND instr(body, '안동고려문화선양회') = 0`,
      args: [anchor, item + anchor, anchor],
    });
    for (const tag of ["고려문화", "제6회 영가포럼", "안동고려문화선양회", "국회의원회관"]) {
      await client.execute({
        sql: `INSERT OR IGNORE INTO article_tags (article_id, tag)
              SELECT id, ? FROM articles WHERE chapter = 'yeongi' AND slug = '9dae-chuim'`,
        args: [tag],
      });
    }
    await markMigration(client, "yeongi-9dae-goryeo-2026-12-02-v1");
  }

  // 회원 명단 수정 (2026-12-02 사용자 요청 표 그대로). 이름마다 한 사람뿐인 것을 확인했다.
  // 빈 칸은 그대로 두고, 적힌 칸만 바꾼다. 'x'·'경력 삭제'는 그 칸을 비운다.
  // 표 아래 7명(권기창·정태주·이대원·임대식·김준영·김호태·권재동)은 명단에 없어 넣지 않았다.
  if (!(await hasMigration(client, "directory-edit-2026-12-02-v1"))) {
    // [이름, 한자, 직장·직위, 경력] — null 은 그대로 둠
    const EDIT: [string, string | null, string | null, string | null][] = [
      ["강감창", "姜玪昌", "SH공사 이사 겸 ESG경영위원장", "서울시 시의원 3선"],
      ["강원옥", null, "영가회 사무국장", null],
      ["강익구", null, "뷰티 귀금속 도매 대표", "재경 안동시 일직면 향우회장, 재경 예일매디텍고 총동문회장"],
      ["권기원", "權奇元", "다경에스앤디 대표, 실내건축업", null],
      ["권영규", null, "대한 적십지사 서울지사 회장", null],
      ["권영명", "權寧明", null, null],
      ["권영하", "權寧河", "주) 장보로로지스 대표이사, 재경 경안고 동문회 회장", null],
      ["권오을", null, "국가보훈부 장관", null],
      ["권정섭", "權貞燮", null, null],
      ["권혁수", "權赫洙", null, ""],
      ["김동진", "金東鎭", "주식회사 제이엠로보틱스 대표이사", null],
      ["김왕구", "金汪九", "군사정보발전 연구소 고문", null],
      ["김해천", "金海天", null, null],
      ["남연호", "南然豪", null, null],
      ["류경희", null, "노무법인 와이케이 대표", "고용노동부 산업안전본부장, 중당노동위원회 사무처장"],
      ["류성걸", null, "", "제19,21대 국회의원,  기획재정부 제2차관"],
      ["박형배", "朴亨培", null, null],
      ["서명교", "徐明敎", null, null],
      ["이원석", "李遠錫", null, null],
      ["이유대", "李裕旲", null, null],
      ["이재갑", "李在甲", null, null],
      ["이정권", "李正權", null, null],
      ["이정환", "李廷煥", null, null],
      ["임섬근", "林閃根", null, null],
      ["정문황", "鄭文煌", null, null],
      ["정의원", "鄭義源", null, null],
      ["조영두", "曺永斗", null, null],
      ["황인수", "黃仁洙", null, null],
      ["황현대", "黃鉉垈", null, null],
    ];
    for (const [name, hanja, position, career] of EDIT) {
      await client.execute({
        sql: `UPDATE directory_members
                 SET hanja = COALESCE(?, hanja),
                     position = COALESCE(?, position),
                     career = COALESCE(?, career)
               WHERE name = ?`,
        args: [hanja, position, career, name],
      });
    }
    // 이름 바로잡음: 윤흥식 → 윤홍식(尹洪植)
    await client.execute(
      `UPDATE directory_members SET name = '윤홍식', sort_key = '윤홍식', hanja = '尹洪植'
        WHERE name = '윤흥식'`
    );
    // 삭제 요청 2명
    await client.execute(
      `DELETE FROM directory_members WHERE name IN ('금창태', '김해길')`
    );
    const cnt = await client.execute("SELECT COUNT(*) AS n FROM directory_members");
    const n = Number((cnt.rows[0] as unknown as { n: number }).n);
    if (n > 0) {
      await client.execute({
        sql: "INSERT OR REPLACE INTO directory_meta (key, value) VALUES ('count', ?)",
        args: [String(n)],
      });
    }
    await markMigration(client, "directory-edit-2026-12-02-v1");
  }

  // 회원 명단 — 새 회원 7명 추가 (2026-12-02 사용자 요청 표 그대로)
  if (!(await hasMigration(client, "directory-add-2026-12-02-v1"))) {
    // [이름, 한자, 직장·직위, 경력]
    const ADD: [string, string | null, string, string][] = [
      ["권기창", "權奇菖", "안동시장", "안동대 교수"],
      ["정태주", "鄭泰柱", "국립경국대학교 총장", ""],
      ["이대원", null, "안동상공회의소 소장", ""],
      ["임대식", "林大植", "안동문화원 원장", ""],
      ["김준영", "金俊英", "안동제비원전통식품㈜ 대표", "(사)중소기업청년융합회 이사장"],
      ["김호태", null, "안동문화원 원장", ""],
      ["권재동", null, "안동명가김치 대표", "율광건설 대표"],
    ];
    for (const [name, hanja, position, career] of ADD) {
      await client.execute({
        sql: `INSERT INTO directory_members (name, hanja, position, career, page_no, sort_key)
              SELECT ?, ?, ?, ?, NULL, ?
              WHERE NOT EXISTS (SELECT 1 FROM directory_members WHERE name = ?)`,
        args: [name, hanja, position, career, name, name],
      });
    }
    const cnt = await client.execute("SELECT COUNT(*) AS n FROM directory_members");
    const n = Number((cnt.rows[0] as unknown as { n: number }).n);
    if (n > 0) {
      await client.execute({
        sql: "INSERT OR REPLACE INTO directory_meta (key, value) VALUES ('count', ?)",
        args: [String(n)],
      });
    }
    await markMigration(client, "directory-add-2026-12-02-v1");
  }

  // 갤러리 (2026-12-02 요청) — 제목이 비슷한 2024년 원로 간담회 앨범 둘을 날짜로 나눈다.
  // 8-11호 2면: 4월17일 원로회원 간담회 / 8-13호 2면: 2024년 11월20일 원로회의 간담회.
  // 이름이 처음 넣은 그대로일 때만 바꾼다(집무실에서 고친 이름은 두다).
  if (!(await hasMigration(client, "gallery-wonro-2024-dates-v1"))) {
    const FIX: [slug: string, oldName: string, newName: string, date: string][] = [
      ["ev-2024-wonro-11", "원로회원 간담회", "4월 17일 원로회원 간담회", "2024-04-17"],
      ["ev-2024-wonro-13", "원로회의 간담회", "11월 20일 원로회의 간담회", "2024-11-20"],
    ];
    for (const [slug, oldName, newName, date] of FIX) {
      await client.execute({
        sql: `UPDATE photo_categories SET name = ?, event_date = COALESCE(event_date, ?)
               WHERE slug = ? AND name = ?`,
        args: [newName, date, slug, oldName],
      });
      await client.execute({
        sql: `UPDATE photos SET taken_at = ?
               WHERE taken_at = '2024'
                 AND category_id = (SELECT id FROM photo_categories WHERE slug = ?)`,
        args: [date, slug],
      });
    }
    await markMigration(client, "gallery-wonro-2024-dates-v1");
  }

  // 갤러리 (2026-12-02 요청) — 제1대 김해길 회장 시기 사진을 40년사에서 더한다.
  // 1대 장(27~53쪽)에서 캡션·본문으로 무엇인지 확인되는 것만: 영가문화 제1집 표지(34쪽),
  // 제2집 〈그 단새 스무해가〉 표지(44쪽, 1998.7.10 발간 — 43쪽 본문). 캡션 없는 49쪽 행사 사진과
  // 장 끝 단체사진(연도 안 보임)은 넣지 않았다.
  if (!(await hasMigration(client, "gallery-1dae-40y-2026-12-02-v1"))) {
    const one = await client.execute(
      "SELECT id FROM photo_categories WHERE slug = 'ev-1982-0325-munhwa1'"
    );
    if (one.rows.length) {
      const cid = Number((one.rows[0] as unknown as { id: number }).id);
      await client.execute({
        sql: `INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility)
              SELECT ?, ?, ?, ?, ?, 1, 'public'
              WHERE NOT EXISTS (SELECT 1 FROM photos WHERE category_id = ? AND image_url = ?)`,
        args: [
          cid, "《영가문화》 제1집 표지", "《영가회 40년사》 34쪽",
          "/archive-photos/gallery/1982/1982-0325-munhwa1/02.webp", "1982-03-25",
          cid, "/archive-photos/gallery/1982/1982-0325-munhwa1/02.webp",
        ],
      });
    }
    const url2 = "/archive-photos/gallery/1998/1998-0710-munhwa2/01.webp";
    await client.execute({
      sql: `INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position, year, event_date, hidden)
            VALUES (?, 'ev-1998-0710-munhwa2', ?, ?, 0, 1998, '1998-07-10', 0)`,
      args: [
        "7월 10일 《영가문화》 제2집 〈그 단새 스무해가〉 발간",
        "창립 21주년 — 영가회(회장 김해길) · 《영가회 40년사》",
        url2,
      ],
    });
    await client.execute({
      sql: `INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility)
            SELECT id, ?, ?, ?, '1998-07-10', 0, 'public' FROM photo_categories
             WHERE slug = 'ev-1998-0710-munhwa2'
               AND NOT EXISTS (SELECT 1 FROM photos p WHERE p.image_url = ?)`,
      args: [
        "《영가문화》 제2집 〈그 단새 스무해가〉 표지 — 永嘉會 創立21周年 紀念",
        "《영가회 40년사》 44쪽",
        url2,
        url2,
      ],
    });
    await markMigration(client, "gallery-1dae-40y-2026-12-02-v1");
  }

  // 2026년 4차 이사회 (2026-12-01) — 행사 글과 갤러리 앨범(사용자가 준 사진 8장).
  if (!(await hasMigration(client, "isahoe-4cha-2026-v1"))) {
    await restoreArticlesFromFiles(client, [["moim", "9dae-2026-isahoe-4cha"]]);
    const gfile = path.join(process.cwd(), "content", "gallery", "events-2026.json");
    if (fs.existsSync(gfile)) {
      type Ev = {
        slug: string; year: number; event_date: string | null; name: string;
        description: string; source: string;
        photos: { url: string; title: string; source: string }[];
      };
      const e = (JSON.parse(fs.readFileSync(gfile, "utf8")) as Ev[]).find(
        (x) => x.slug === "ev-2026-1201-isahoe"
      );
      if (e) {
        const desc = [e.description, e.source].filter(Boolean).join(" · ");
        await client.execute({
          sql: `INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position, year, event_date, hidden)
                VALUES (?, ?, ?, ?, 0, ?, ?, 0)`,
          args: [e.name, e.slug, desc, e.photos[0]?.url ?? null, e.year, e.event_date],
        });
        const found = await client.execute({ sql: "SELECT id FROM photo_categories WHERE slug = ?", args: [e.slug] });
        const cid = Number((found.rows[0] as unknown as { id: number }).id);
        const have = await client.execute({ sql: "SELECT COUNT(*) AS n FROM photos WHERE category_id = ?", args: [cid] });
        if (Number((have.rows[0] as unknown as { n: number }).n) === 0) {
          await client.batch(
            e.photos.map((ph, pos) => ({
              sql: `INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility)
                    VALUES (?, ?, ?, ?, ?, ?, 'public')`,
              args: [cid, ph.title, ph.source, ph.url, e.event_date ?? String(e.year), pos] as (string | number | null)[],
            })),
            "write"
          );
        }
      }
    }
    await markMigration(client, "isahoe-4cha-2026-v1");
  }

  // 《영가회 40년사》 화보(476~507쪽, eBook 13 〈사진으로 보는 영가〉)에서 갤러리에 빠져 있던
  // 사진 40장 — 기존 앨범 8곳에 12장 보태고, 새 앨범 8개(28장). 날짜·캡션이 없는 사진은
  // ev-undated-40y-hwabo 한 앨범에 모아 갤러리 맨 아래 〈날짜 미상〉 칸에 보인다.
  // 같은 image_url 이 이미 있으면 건너뛴다(재실행 안전).
  if (!(await hasMigration(client, "gallery-40y-hwabo-missing-2026-12-19-v1"))) {
    const gfile = path.join(process.cwd(), "content", "gallery", "events.json");
    if (fs.existsSync(gfile)) {
      type Ev = {
        slug: string; year: number | null; event_date: string | null; name: string;
        description: string; source: string;
        photos: { url: string; title: string; source: string }[];
      };
      const slugs = new Set([
        "ev-2003-0415-chukha", "ev-2008-0109-sinnyeon", "ev-2009-0620-china", "ev-2010-sinnyeon",
        "ev-2012-sinnyeon", "ev-2015-0109-sinnyeon", "ev-2015-0917-imsi",
        "ev-2003-1215-bokjuhoe", "ev-2008-1125-uljin", "ev-2009-cheongnamdae", "ev-2009-9gaegyo",
        "ev-2014-0417-junggyeong", "ev-2016-hyangwoohoe", "ev-2018-1027-9gaegyo", "ev-undated-40y-hwabo",
      ]);
      const evs = (JSON.parse(fs.readFileSync(gfile, "utf8")) as Ev[]).filter((x) => slugs.has(x.slug));
      for (const e of evs) {
        const desc = [e.description, e.source].filter(Boolean).join(" · ");
        await client.execute({
          sql: `INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position, year, event_date, hidden)
                VALUES (?, ?, ?, ?, 0, ?, ?, 0)`,
          args: [e.name, e.slug, desc, e.photos[0]?.url ?? null, e.year, e.event_date],
        });
        const found = await client.execute({ sql: "SELECT id FROM photo_categories WHERE slug = ?", args: [e.slug] });
        if (found.rows.length === 0) continue;
        const cid = Number((found.rows[0] as unknown as { id: number }).id);
        const have = await client.execute({
          sql: "SELECT image_url, position FROM photos WHERE category_id = ?",
          args: [cid],
        });
        const urls = new Set(have.rows.map((r) => String((r as unknown as { image_url: string }).image_url)));
        let pos = have.rows.reduce(
          (m, r) => Math.max(m, Number((r as unknown as { position: number }).position ?? 0)),
          -1
        );
        const add = e.photos.filter((ph) => !urls.has(ph.url));
        if (add.length === 0) continue;
        await client.batch(
          add.map((ph) => ({
            sql: `INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility)
                  VALUES (?, ?, ?, ?, ?, ?, 'public')`,
            args: [cid, ph.title, ph.source, ph.url, e.event_date ?? (e.year != null ? String(e.year) : null), ++pos] as (
              | string
              | number
              | null
            )[],
          })),
          "write"
        );
      }
    }
    await markMigration(client, "gallery-40y-hwabo-missing-2026-12-19-v1");
  }

  // 사용자 요청(2026-12-19): 날짜 미상 앨범의 479쪽 재경안동향우회 신년교례회와 484쪽
  // 〈그단새 20년이 흘렀습니다〉 2장을 초대(1대) 회장 목록에 보이게 — 날짜는 그대로 '미상'.
  // 새 앨범 ev-era1-40y-hwabo 로 사진 행을 옮긴다(파일 주소는 그대로).
  if (!(await hasMigration(client, "gallery-era1-40y-hwabo-2026-12-19-v1"))) {
    const name = "제1대 김해길 회장 시기 사진 — 연도 미상";
    const desc = "책에 날짜가 없는 사진 · 편집실 판단으로 제1대 회장 시기에 둠 · 《영가회 40년사》 화보 479·484쪽";
    const urls = [
      "/archive-photos/gallery/undated/40y-hwabo/07.webp",
      "/archive-photos/gallery/undated/40y-hwabo/08.webp",
      "/archive-photos/gallery/undated/40y-hwabo/09.webp",
    ];
    await client.execute({
      sql: `INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position, year, event_date, hidden)
            VALUES (?, 'ev-era1-40y-hwabo', ?, ?, 0, NULL, NULL, 0)`,
      args: [name, desc, urls[1]],
    });
    const found = await client.execute("SELECT id FROM photo_categories WHERE slug = 'ev-era1-40y-hwabo'");
    if (found.rows.length > 0) {
      const cid = Number((found.rows[0] as unknown as { id: number }).id);
      await client.batch(
        urls.map((u, pos) => ({
          sql: "UPDATE photos SET category_id = ?, position = ? WHERE image_url = ?",
          args: [cid, pos, u],
        })),
        "write"
      );
    }
    await markMigration(client, "gallery-era1-40y-hwabo-2026-12-19-v1");
  }

  // 사용자 요청(2026-12-19): 477쪽 〈홍가네 한우 설곰탕〉 앞 단체사진도 초대(1대) 회장 목록으로.
  if (!(await hasMigration(client, "gallery-era1-40y-hwabo-2026-12-19-v2"))) {
    const found = await client.execute("SELECT id FROM photo_categories WHERE slug = 'ev-era1-40y-hwabo'");
    if (found.rows.length > 0) {
      const cid = Number((found.rows[0] as unknown as { id: number }).id);
      await client.execute({
        sql: "UPDATE photos SET category_id = ?, position = 3 WHERE image_url = ?",
        args: [cid, "/archive-photos/gallery/undated/40y-hwabo/04.webp"],
      });
      await client.execute({
        sql: "UPDATE photo_categories SET description = ? WHERE id = ?",
        args: [
          "책에 날짜가 없는 사진 · 편집실 판단으로 제1대 회장 시기에 둠 · 《영가회 40년사》 화보 477·479·484쪽",
          cid,
        ],
      });
    }
    await markMigration(client, "gallery-era1-40y-hwabo-2026-12-19-v2");
  }

  // 사용자 요청(2026-12-19): 477쪽 〈홍가네 한우 설곰탕〉 단체사진과 478쪽 2장은 2대 류목기 회장 목록으로.
  // 새 앨범 ev-era2-40y-hwabo 로 사진 행을 옮기고, 1대 앨범 설명에서 477쪽을 뺀다.
  if (!(await hasMigration(client, "gallery-era2-40y-hwabo-2026-12-19-v1"))) {
    const urls = [
      "/archive-photos/gallery/undated/40y-hwabo/04.webp",
      "/archive-photos/gallery/undated/40y-hwabo/05.webp",
      "/archive-photos/gallery/undated/40y-hwabo/06.webp",
    ];
    await client.execute({
      sql: `INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position, year, event_date, hidden)
            VALUES (?, 'ev-era2-40y-hwabo', ?, ?, 0, NULL, NULL, 0)`,
      args: [
        "제2대 류목기 회장 시기 사진 — 연도 미상",
        "책에 날짜가 없는 사진 · 편집실 판단으로 제2대 회장 시기에 둠 · 《영가회 40년사》 화보 477·478쪽",
        urls[0],
      ],
    });
    const found = await client.execute("SELECT id FROM photo_categories WHERE slug = 'ev-era2-40y-hwabo'");
    if (found.rows.length > 0) {
      const cid = Number((found.rows[0] as unknown as { id: number }).id);
      await client.batch(
        urls.map((u, pos) => ({
          sql: "UPDATE photos SET category_id = ?, position = ? WHERE image_url = ?",
          args: [cid, pos, u],
        })),
        "write"
      );
    }
    await client.execute({
      sql: "UPDATE photo_categories SET description = ? WHERE slug = 'ev-era1-40y-hwabo'",
      args: ["책에 날짜가 없는 사진 · 편집실 판단으로 제1대 회장 시기에 둠 · 《영가회 40년사》 화보 479·484쪽"],
    });
    await markMigration(client, "gallery-era2-40y-hwabo-2026-12-19-v1");
  }

  // 사용자 요청(2026-12-19): 476쪽 2장·477쪽 (1)도 2대 류목기 회장 목록으로. 2대 앨범은 476~478쪽 6장.
  // 날짜 미상 앨범의 표지(01.webp)가 옮겨 가므로 표지를 남은 사진(489쪽)으로 바꾼다.
  if (!(await hasMigration(client, "gallery-era2-40y-hwabo-2026-12-19-v2"))) {
    const found = await client.execute("SELECT id FROM photo_categories WHERE slug = 'ev-era2-40y-hwabo'");
    if (found.rows.length > 0) {
      const cid = Number((found.rows[0] as unknown as { id: number }).id);
      const order = ["01", "02", "03", "04", "05", "06"];
      await client.batch(
        [
          ...order.map((n, pos) => ({
            sql: "UPDATE photos SET category_id = ?, position = ? WHERE image_url = ?",
            args: [cid, pos, `/archive-photos/gallery/undated/40y-hwabo/${n}.webp`] as (string | number)[],
          })),
          {
            sql: "UPDATE photo_categories SET cover_url = ?, description = ? WHERE id = ?",
            args: [
              "/archive-photos/gallery/undated/40y-hwabo/01.webp",
              "책에 날짜가 없는 사진 · 편집실 판단으로 제2대 회장 시기에 둠 · 《영가회 40년사》 화보 476~478쪽",
              cid,
            ],
          },
          {
            sql: "UPDATE photo_categories SET cover_url = ? WHERE slug = 'ev-undated-40y-hwabo'",
            args: ["/archive-photos/gallery/undated/40y-hwabo/10.webp"],
          },
        ],
        "write"
      );
    }
    await markMigration(client, "gallery-era2-40y-hwabo-2026-12-19-v2");
  }

  // 연혁 9대 박대섭 회장 글 〈박대섭 회장은〉 (2026-12-19 사용자 요청):
  // '예비역 소장(국방부 차관보)' → '국방부 차관보(예비역 소장)', 세종대 '재임' → '역임'.
  if (!(await hasMigration(client, "yeongi-9dae-bio-order-2026-12-19-v1"))) {
    await client.execute({
      sql: `UPDATE articles SET body = REPLACE(body, ?, ?), updated_at = CURRENT_TIMESTAMP
            WHERE chapter = 'yeongi' AND slug = '9dae-chuim' AND instr(body, ?) > 0`,
      args: [
        "예비역 소장(국방부 차관보)를 거쳐 세종대 교수로 재임하면서",
        "국방부 차관보(예비역 소장)를 거쳐 세종대 교수로 역임하면서",
        "예비역 소장(국방부 차관보)를 거쳐 세종대 교수로 재임하면서",
      ],
    });
    await markMigration(client, "yeongi-9dae-bio-order-2026-12-19-v1");
  }

  // 자료실 (2026-12-20 사용자 요청) — 목록 25번 〈제5회 영가포럼 책자〉(posts.id 5)를
  // 26번 〈제5회 영가포럼(신입회원환영)〉(posts.id 30)에 합친다. 책자 PDF 2개를 30번 글의
  // 첨부 뒤에 옮기고 빈 5번 글만 지운다(파일은 지우지 않음). 제목이 그대로일 때만.
  if (!(await hasMigration(client, "board-merge-forum5-2026-12-20-v1"))) {
    const a = await client.execute("SELECT title FROM posts WHERE id = 5");
    const b = await client.execute("SELECT title FROM posts WHERE id = 30");
    const t5 = a.rows.length ? String((a.rows[0] as unknown as { title: string }).title).normalize("NFC") : "";
    const t30 = b.rows.length ? String((b.rows[0] as unknown as { title: string }).title).normalize("NFC") : "";
    if (t5.includes("제5회 영가포럼") && t30.includes("제5회 영가포럼")) {
      const mx = await client.execute(
        "SELECT COALESCE(MAX(position), -1) AS m FROM post_attachments WHERE post_id = 30"
      );
      const base = Number((mx.rows[0] as unknown as { m: number }).m) + 1;
      await client.execute({
        sql: `UPDATE post_attachments SET post_id = 30, position = ? + position
               WHERE post_id = 5`,
        args: [base],
      });
      const left = await client.execute("SELECT COUNT(*) AS n FROM post_attachments WHERE post_id = 5");
      if (Number((left.rows[0] as unknown as { n: number }).n) === 0) {
        await client.execute("DELETE FROM posts WHERE id = 5");
      }
    }
    await markMigration(client, "board-merge-forum5-2026-12-20-v1");
  }

  // 자료실 (2026-12-20 사용자 요청) — 목록 2번 〈2024년 정기총회〉(posts.id 16)와
  // 3번 〈24년도(1217) 이사회 자료〉(posts.id 7)를 합친다. 제목은 사용자가 고른
  // '2024년 정기총회·이사회 자료'. 7번 첨부를 16번 뒤로 옮기고 빈 7번 글만 지운다(파일은 그대로).
  if (!(await hasMigration(client, "board-merge-2024-2026-12-20-v1"))) {
    const a = await client.execute("SELECT title FROM posts WHERE id = 7");
    const b = await client.execute("SELECT title FROM posts WHERE id = 16");
    const t7 = a.rows.length ? String((a.rows[0] as unknown as { title: string }).title).normalize("NFC") : "";
    const t16 = b.rows.length ? String((b.rows[0] as unknown as { title: string }).title).normalize("NFC") : "";
    if (t7.includes("1217") && t16.includes("2024년 정기총회")) {
      const mx = await client.execute(
        "SELECT COALESCE(MAX(position), -1) AS m FROM post_attachments WHERE post_id = 16"
      );
      const base = Number((mx.rows[0] as unknown as { m: number }).m) + 1;
      await client.execute({
        sql: "UPDATE post_attachments SET post_id = 16, position = ? + position WHERE post_id = 7",
        args: [base],
      });
      await client.execute(
        "UPDATE posts SET title = '2024년 정기총회·이사회 자료', updated_at = CURRENT_TIMESTAMP WHERE id = 16"
      );
      const left = await client.execute("SELECT COUNT(*) AS n FROM post_attachments WHERE post_id = 7");
      if (Number((left.rows[0] as unknown as { n: number }).n) === 0) {
        await client.execute("DELETE FROM posts WHERE id = 7");
      }
    }
    await markMigration(client, "board-merge-2024-2026-12-20-v1");
  }

  // 자료실 (2026-12-20 사용자 요청) — 2025년 1차 이사회(3.7)·3차 운영협의회(9.1) 회의 자료.
  // 사용자가 준 hwp 원본 그대로(사용자가 '원본 그대로 올림'을 골랐다). 자료 날짜로 정렬된다.
  if (!(await hasMigration(client, "board-2025-isahoe1-unyeong3-2026-12-20-v1"))) {
    const ITEMS: [title: string, date: string, file: string, name: string][] = [
      ["2025년 1차 이사회", "2025-03-07", "2025-1-isahoe.hwp", "25-1차이사회.hwp"],
      ["2025년 3차 운영협의회", "2025-09-01", "2025-3-unyeong-hyeopuihoe.hwp", "25-3차운영협회의.hwp"],
    ];
    for (const [title, date, file, name] of ITEMS) {
      const dup = await client.execute({ sql: "SELECT id FROM posts WHERE title = ? LIMIT 1", args: [title] });
      if (dup.rows.length) continue;
      const fp = path.join(process.cwd(), "public", "board-files", file);
      const size = fs.existsSync(fp) ? fs.statSync(fp).size : 0;
      const r = await client.execute({
        sql: `INSERT INTO posts (kind, title, body, author_id, author_name, pinned, doc_date)
              VALUES ('material', ?, '', NULL, '관리자', 0, ?)`,
        args: [title, date],
      });
      await client.execute({
        sql: `INSERT INTO post_attachments (post_id, file_url, file_name, file_size, mime, position)
              VALUES (?, ?, ?, ?, 'application/x-hwp', 0)`,
        args: [Number(r.lastInsertRowid), `/board-files/${file}`, name, size],
      });
    }
    await markMigration(client, "board-2025-isahoe1-unyeong3-2026-12-20-v1");
  }

  // 자료실 날짜순 (2026-12-20 사용자 요청) — 연도만 읽히던 2025년 회의 자료에 첨부 hwp
  // 첫 쪽의 회의 날짜를 자료 날짜로 넣는다. 날짜가 이미 있으면 두다.
  if (!(await hasMigration(client, "board-2025-docdates-2026-12-20-v1"))) {
    const DATES: [id: number, titleHas: string, date: string][] = [
      [9, "2차", "2025-05-28"], // 2025-2차 운영협의회 25.5.28(수)
      [10, "2차", "2025-06-18"], // 2025-2차 이사회 25.6.18(수)
      [12, "3차", "2025-09-01"], // 2025년 3차 이사회 25.9.1(월)
      [14, "4차", "2025-11-03"], // 2025년 4차 운영협의회 25.11.3(월)
      [13, "4차", "2025-12-03"], // 2025년 4차 정기 이사회 25.12.3(수)
    ];
    for (const [id, has, date] of DATES) {
      const r = await client.execute({ sql: "SELECT title, doc_date FROM posts WHERE id = ?", args: [id] });
      if (!r.rows.length) continue;
      const row = r.rows[0] as unknown as { title: string; doc_date: string | null };
      const t = String(row.title).normalize("NFC");
      if (!t.includes("2025") || !t.includes(has)) continue;
      if (row.doc_date && String(row.doc_date).trim().length > 4) continue;
      await client.execute({ sql: "UPDATE posts SET doc_date = ? WHERE id = ?", args: [date, id] });
    }
    await markMigration(client, "board-2025-docdates-2026-12-20-v1");
  }

  // 자료실 (2026-12-20 사용자 요청) — 2027. 2. 1 회칙 개정(제14조 ④ 명예의 전당 신설)과
  // 회칙·정관 원문 hwp 두 개. 사용자가 '두 파일 모두 원본 그대로'를 골랐다.
  if (!(await hasMigration(client, "board-2027-hoechik-jeonggwan-2026-12-20-v1"))) {
    const title = "27년 회칙과 정관";
    const dup = await client.execute({ sql: "SELECT id FROM posts WHERE title = ? LIMIT 1", args: [title] });
    if (dup.rows.length === 0) {
      const r = await client.execute({
        sql: `INSERT INTO posts (kind, title, body, author_id, author_name, pinned, doc_date)
              VALUES ('material', ?, '', NULL, '관리자', 0, NULL)`,
        args: [title],
      });
      const pid = Number(r.lastInsertRowid);
      const FILES: [file: string, name: string][] = [
        ["2027-hoechik-gaejeong.hwp", "27년회칙개정.hwp"],
        ["2027-hoechik-jeonggwan.hwp", "27년 회칙과 정관.hwp"],
      ];
      for (let i = 0; i < FILES.length; i++) {
        const [file, name] = FILES[i];
        const fp = path.join(process.cwd(), "public", "board-files", file);
        const size = fs.existsSync(fp) ? fs.statSync(fp).size : 0;
        await client.execute({
          sql: `INSERT INTO post_attachments (post_id, file_url, file_name, file_size, mime, position)
                VALUES (?, ?, ?, ?, 'application/x-hwp', ?)`,
          args: [pid, `/board-files/${file}`, name, size, i],
        });
      }
    }
    await markMigration(client, "board-2027-hoechik-jeonggwan-2026-12-20-v1");
  }

  // 자료실 (2026-12-20 사용자 요청) — 〈2025. 11월 역대회장 간담회 자료〉(posts.id 1)에
  // 두 차례 간담회 자료가 함께 있어 날짜대로 나누고 제목을 '2026-3차 역대회장간담회' 식으로:
  //   1차역대회장간담회25.11.22.hwp(첨부 90) → '2025-1차 역대회장간담회' 2025-11-22
  //   2차역대회장간담회26.6.30.hwp(첨부 91)  → '2026-2차 역대회장간담회' 2026-06-30 (새 글)
  if (!(await hasMigration(client, "board-split-yeokdae-2026-12-20-v1"))) {
    const a = await client.execute(
      "SELECT id, file_name FROM post_attachments WHERE post_id = 1 AND id IN (90, 91)"
    );
    const names = new Map(
      a.rows.map((r) => {
        const row = r as unknown as { id: number; file_name: string };
        return [Number(row.id), String(row.file_name).normalize("NFC")] as const;
      })
    );
    if ((names.get(90) ?? "").includes("25.11.22") && (names.get(91) ?? "").includes("26.6.30")) {
      await client.execute(
        "UPDATE posts SET title = '2025-1차 역대회장간담회', doc_date = '2025-11-22', updated_at = CURRENT_TIMESTAMP WHERE id = 1"
      );
      const dup = await client.execute("SELECT id FROM posts WHERE title = '2026-2차 역대회장간담회' LIMIT 1");
      let pid: number;
      if (dup.rows.length) {
        pid = Number((dup.rows[0] as unknown as { id: number }).id);
      } else {
        const r = await client.execute(
          `INSERT INTO posts (kind, title, body, author_id, author_name, pinned, doc_date)
           SELECT kind, '2026-2차 역대회장간담회', '', author_id, author_name, 0, '2026-06-30' FROM posts WHERE id = 1`
        );
        pid = Number(r.lastInsertRowid);
      }
      await client.execute({
        sql: "UPDATE post_attachments SET post_id = ?, position = 0 WHERE id = 91 AND post_id = 1",
        args: [pid],
      });
    }
    await markMigration(client, "board-split-yeokdae-2026-12-20-v1");
  }

  // 갤러리 (2026-12-20 사용자 요청) — 2026년 9월 28일 행사 사진 6장(사용자가 줌).
  // 그날은 3차 역대회장 간담회·4차 이사회 자료의 '4차 시연 : 9월 28일, 대륙아주 회의실, 전,현 집행부'.
  if (!(await hasMigration(client, "gallery-2026-0928-siyeon-v1"))) {
    const gfile = path.join(process.cwd(), "content", "gallery", "events-2026.json");
    if (fs.existsSync(gfile)) {
      type Ev = {
        slug: string; year: number; event_date: string | null; name: string;
        description: string; source: string;
        photos: { url: string; title: string; source: string }[];
      };
      const e = (JSON.parse(fs.readFileSync(gfile, "utf8")) as Ev[]).find(
        (x) => x.slug === "ev-2026-0928-siyeon"
      );
      if (e) {
        const desc = [e.description, e.source].filter(Boolean).join(" · ");
        await client.execute({
          sql: `INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position, year, event_date, hidden)
                VALUES (?, ?, ?, ?, 0, ?, ?, 0)`,
          args: [e.name, e.slug, desc, e.photos[0]?.url ?? null, e.year, e.event_date],
        });
        const found = await client.execute({ sql: "SELECT id FROM photo_categories WHERE slug = ?", args: [e.slug] });
        const cid = Number((found.rows[0] as unknown as { id: number }).id);
        const have = await client.execute({ sql: "SELECT COUNT(*) AS n FROM photos WHERE category_id = ?", args: [cid] });
        if (Number((have.rows[0] as unknown as { n: number }).n) === 0) {
          await client.batch(
            e.photos.map((ph, pos) => ({
              sql: `INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility)
                    VALUES (?, ?, ?, ?, ?, ?, 'public')`,
              args: [cid, ph.title, ph.source, ph.url, e.event_date ?? String(e.year), pos] as (string | number | null)[],
            })),
            "write"
          );
        }
      }
    }
    await markMigration(client, "gallery-2026-0928-siyeon-v1");
  }

  // 행사 〈2026년 4차 이사회〉 시연 표의 '9월 28일'에 그날 앨범 링크 (2026-12-20 사용자 요청)
  if (!(await hasMigration(client, "moim-isahoe4-0928-link-2026-12-20-v1"))) {
    const from = "| 4차 | 9월 28일 | 대륙아주 회의실 | 전·현 집행부 |";
    const to = "| 4차 | [9월 28일](/gallery?category=ev-2026-0928-siyeon) | 대륙아주 회의실 | 전·현 집행부 |";
    await client.execute({
      sql: `UPDATE articles SET body = REPLACE(body, ?, ?), updated_at = CURRENT_TIMESTAMP
            WHERE chapter = 'moim' AND slug = '9dae-2026-isahoe-4cha' AND instr(body, ?) > 0`,
      args: [from, to, from],
    });
    await markMigration(client, "moim-isahoe4-0928-link-2026-12-20-v1");
  }
  // v1 은 마크다운 표 줄을 찾았는데, 이 글의 본문은 HTML 로 저장돼 있어 맞지 않았다.
  if (!(await hasMigration(client, "moim-isahoe4-0928-link-2026-12-20-v2"))) {
    const from = "<td>9월 28일</td>";
    const to = '<td><a href="/gallery?category=ev-2026-0928-siyeon">9월 28일</a></td>';
    await client.execute({
      sql: `UPDATE articles SET body = REPLACE(body, ?, ?), updated_at = CURRENT_TIMESTAMP
            WHERE chapter = 'moim' AND slug = '9dae-2026-isahoe-4cha' AND instr(body, ?) > 0`,
      args: [from, to, from],
    });
    await markMigration(client, "moim-isahoe4-0928-link-2026-12-20-v2");
  }

  // 행사 글과 갤러리 앨범 (2026-12-23 사용자 요청) — 2014.7.3 '안동역에서' 노래비 제막식.
  // 사진은 《영가회보》 8-2호 10면에 실린 것.
  if (!(await hasMigration(client, "noraebi-2014-0703-v1"))) {
    await syncArticleFromFile(client, "moim", "5dae-2014-andongyeok-noraebi");
    const gfile = path.join(process.cwd(), "content", "gallery", "events.json");
    if (fs.existsSync(gfile)) {
      type Ev = {
        slug: string; year: number; event_date: string | null; name: string;
        description: string; source: string;
        photos: { url: string; title: string; source: string }[];
      };
      const e = (JSON.parse(fs.readFileSync(gfile, "utf8")) as Ev[]).find(
        (x) => x.slug === "ev-2014-0703-noraebi"
      );
      if (e) {
        await client.execute({
          sql: `INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position, year, event_date, hidden)
                VALUES (?, ?, ?, ?, 0, ?, ?, 0)`,
          args: [
            e.name, e.slug, [e.description, e.source].filter(Boolean).join(" · "),
            e.photos[0]?.url ?? null, e.year, e.event_date,
          ],
        });
        const found = await client.execute({ sql: "SELECT id FROM photo_categories WHERE slug = ?", args: [e.slug] });
        const cid = Number((found.rows[0] as unknown as { id: number }).id);
        const have = await client.execute({ sql: "SELECT COUNT(*) AS n FROM photos WHERE category_id = ?", args: [cid] });
        if (Number((have.rows[0] as unknown as { n: number }).n) === 0) {
          await client.batch(
            e.photos.map((ph, pos) => ({
              sql: `INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility)
                    VALUES (?, ?, ?, ?, ?, ?, 'public')`,
              args: [cid, ph.title, ph.source, ph.url, e.event_date ?? String(e.year), pos] as (string | number | null)[],
            })),
            "write"
          );
        }
      }
    }
    await markMigration(client, "noraebi-2014-0703-v1");
  }
  // 제막식 당일 사진 14장 추가 (2026-12-23 사용자 요청 — 사진 사용 허락을 받았다고 하심).
  // 앨범에 없는 사진만 넣고, 순서·표지·설명은 events.json 을 따른다.
  if (!(await hasMigration(client, "noraebi-2014-0703-photos-v2"))) {
    await syncArticleFromFile(client, "moim", "5dae-2014-andongyeok-noraebi");
    const gfile = path.join(process.cwd(), "content", "gallery", "events.json");
    const found = await client.execute("SELECT id FROM photo_categories WHERE slug = 'ev-2014-0703-noraebi'");
    if (fs.existsSync(gfile) && found.rows.length) {
      const cid = Number((found.rows[0] as unknown as { id: number }).id);
      const e = (
        JSON.parse(fs.readFileSync(gfile, "utf8")) as {
          slug: string; description: string; source: string;
          photos: { url: string; title: string; source: string }[];
        }[]
      ).find((x) => x.slug === "ev-2014-0703-noraebi");
      if (e) {
        const stmts: { sql: string; args: (string | number | null)[] }[] = [
          {
            sql: "UPDATE photo_categories SET description = ?, cover_url = ? WHERE id = ?",
            args: [`${e.description} · ${e.source}`, e.photos[0].url, cid],
          },
        ];
        e.photos.forEach((ph, pos) => {
          stmts.push(
            {
              sql: `INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility)
                    SELECT ?, ?, ?, ?, '2014-07-03', ?, 'public'
                    WHERE NOT EXISTS (SELECT 1 FROM photos WHERE category_id = ? AND image_url = ?)`,
              args: [cid, ph.title, ph.source, ph.url, pos, cid, ph.url],
            },
            {
              sql: "UPDATE photos SET position = ? WHERE category_id = ? AND image_url = ?",
              args: [pos, cid, ph.url],
            }
          );
        });
        await client.batch(stmts, "write");
      }
    }
    await markMigration(client, "noraebi-2014-0703-photos-v2");
  }

  // 행사 글과 갤러리 앨범 (2026-12-23 사용자 요청) — 2020.1.10 정기총회 및 신년하례회,
  // 안동한지 이영걸 회장 영가문화상. 근거·사진은 사용자가 준 블로그(kyk548.tistory.com/8961263·8961264).
  if (!(await hasMigration(client, "munhwasang-2020-0110-v1"))) {
    await syncArticleFromFile(client, "moim", "7dae-2020-sinnyeon-munhwasang");
    const gfile = path.join(process.cwd(), "content", "gallery", "events.json");
    if (fs.existsSync(gfile)) {
      const e = (
        JSON.parse(fs.readFileSync(gfile, "utf8")) as {
          slug: string; year: number; event_date: string | null; name: string;
          description: string; source: string;
          photos: { url: string; title: string; source: string }[];
        }[]
      ).find((x) => x.slug === "ev-2020-0110-munhwasang");
      if (e) {
        await client.execute({
          sql: `INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position, year, event_date, hidden)
                VALUES (?, ?, ?, ?, 0, ?, ?, 0)`,
          args: [
            e.name, e.slug, [e.description, e.source].filter(Boolean).join(" · "),
            e.photos[0]?.url ?? null, e.year, e.event_date,
          ],
        });
        const found = await client.execute({ sql: "SELECT id FROM photo_categories WHERE slug = ?", args: [e.slug] });
        const cid = Number((found.rows[0] as unknown as { id: number }).id);
        await client.batch(
          e.photos.map((ph, pos) => ({
            sql: `INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility)
                  SELECT ?, ?, ?, ?, ?, ?, 'public'
                  WHERE NOT EXISTS (SELECT 1 FROM photos WHERE category_id = ? AND image_url = ?)`,
            args: [cid, ph.title, ph.source, ph.url, e.event_date ?? String(e.year), pos, cid, ph.url] as (string | number | null)[],
          })),
          "write"
        );
      }
    }
    await markMigration(client, "munhwasang-2020-0110-v1");
  }

  // 연혁 〈제9대 박대섭 회장〉 사단법인 등록 내용 추가 (2026-12-24 사용자 요청).
  // 근거: 「정관 변경허가 신청서」(설립허가일·허가번호), 25-3차 운영협의회 자료(허가 7.30, 등기 8.21, 세무서 신고 8.22).
  // 법인등록번호·고유번호는 싣지 않는다.
  if (!(await hasMigration(client, "yeongi-9dae-sadan-deungrok-2026-12-24-v1"))) {
    const from = "<h2>영가회 조직의 비영리사단법인 등록으로 법적 공신력 및 세제 혜택 등 편의 도모</h2>";
    const to =
      from +
      "<ul><li><p>2025.7.30 서울시 설립허가 (제2025-146호)</p></li>" +
      "<li><p>2025.8.21 법인등기</p></li>" +
      "<li><p>2025.8.22 강남세무서 신고</p></li></ul>";
    await client.execute({
      sql: `UPDATE articles SET body = REPLACE(body, ?, ?), updated_at = CURRENT_TIMESTAMP
            WHERE chapter = 'yeongi' AND slug = '9dae-chuim' AND instr(body, ?) > 0`,
      args: [from, to, from],
    });
    await markMigration(client, "yeongi-9dae-sadan-deungrok-2026-12-24-v1");
  }

  // 전체 글의 긴 줄표(—, 모양이 같은 ―)를 짧은 줄표(-)로 (2026-12-24 사용자 요청).
  // 바꾸기 전 본문은 버전 기록(article_revisions)에 남긴다. updated_at 은 건드리지 않는다.
  if (!(await hasMigration(client, "articles-hyphen-2026-12-24-v1"))) {
    const has = (c: string) => `(instr(${c}, '—') > 0 OR instr(${c}, '―') > 0)`;
    const swap = (c: string) => `${c} = REPLACE(REPLACE(${c}, '—', '-'), '―', '-')`;
    // 본문이 마크다운이거나 <p> 로만 감싼 마크다운이면 줄 맨 앞 줄표를 따로 다뤄야 한다.
    const rows = await client.execute(
      `SELECT id, body FROM articles
       WHERE ${has("body")} AND (substr(ltrim(body, ' ' || char(9,10,13)), 1, 1) <> '<'
         OR (instr(body, '#') > 0 OR instr(body, '|') > 0))`
    );
    const stmts: { sql: string; args: (string | number)[] }[] = [
      { sql: `INSERT INTO article_revisions (article_id, body) SELECT id, body FROM articles WHERE ${has("body")}`, args: [] },
    ];
    for (const r of rows.rows) {
      const row = r as unknown as { id: number; body: string };
      const body = String(row.body);
      const next = looksLikeWrappedMarkdown(body)
        ? hyphenateWrappedMarkdown(body)
        : looksLikeHTML(body)
          ? null // 보통 HTML 은 아래에서 한 번에
          : hyphenateMarkdown(body);
      if (next !== null) {
        stmts.push({
          sql: `UPDATE articles SET body = ? WHERE id = ? AND ${has("body")}`,
          args: [next, Number(row.id)],
        });
      }
    }
    for (const c of ["body", "title", "subtitle", "author", "excerpt"]) {
      stmts.push({ sql: `UPDATE articles SET ${swap(c)} WHERE ${has(c)}`, args: [] });
    }
    await client.batch(stmts, "write");
    await markMigration(client, "articles-hyphen-2026-12-24-v1");
  }

  // 자료실 (2026-12-24 사용자 요청) — 〈27년 회칙과 정관〉을 〈27년 회칙〉·〈27년 정관〉 두 글로.
  // 합본 hwp(2027-hoechik-jeonggwan.hwp)도 내용·서식 그대로 회칙(5쪽)과 정관(7쪽) 두 파일로 잘랐다.
  if (!(await hasMigration(client, "board-split-hoechik-jeonggwan-2026-12-24-v1"))) {
    const sizeOf = (f: string) => {
      const fp = path.join(process.cwd(), "public", "board-files", f);
      return fs.existsSync(fp) ? fs.statSync(fp).size : 0;
    };
    const p = await client.execute("SELECT id FROM posts WHERE title = '27년 회칙과 정관' LIMIT 1");
    if (p.rows.length) {
      const pid = Number((p.rows[0] as unknown as { id: number }).id);
      await client.batch(
        [
          {
            sql: `INSERT INTO posts (kind, title, body, author_id, author_name, pinned, doc_date)
                  SELECT kind, '27년 정관', '', author_id, author_name, 0, doc_date FROM posts
                  WHERE id = ? AND NOT EXISTS (SELECT 1 FROM posts WHERE title = '27년 정관')`,
            args: [pid],
          },
          {
            sql: `INSERT INTO post_attachments (post_id, file_url, file_name, file_size, mime, position)
                  SELECT id, '/board-files/2027-jeonggwan.hwp', '27년 정관.hwp', ?, 'application/x-hwp', 0 FROM posts
                  WHERE title = '27년 정관'
                    AND NOT EXISTS (SELECT 1 FROM post_attachments WHERE file_url = '/board-files/2027-jeonggwan.hwp')`,
            args: [sizeOf("2027-jeonggwan.hwp")],
          },
          {
            sql: `UPDATE post_attachments SET file_url = '/board-files/2027-hoechik.hwp', file_name = '27년 회칙.hwp', file_size = ?
                  WHERE post_id = ? AND file_url = '/board-files/2027-hoechik-jeonggwan.hwp'`,
            args: [sizeOf("2027-hoechik.hwp"), pid],
          },
          { sql: "UPDATE posts SET title = '27년 회칙', updated_at = CURRENT_TIMESTAMP WHERE id = ?", args: [pid] },
        ],
        "write"
      );
    }
    await markMigration(client, "board-split-hoechik-jeonggwan-2026-12-24-v1");
  }

  // 자료실 (2026-12-24 사용자 요청) — 빠져 있던 〈2026년 3차 운영협의회〉(26.8.26) 추가, 날짜순 정렬.
  // hwp 는 26-4차 자료와 같은 기준으로 통장사본·집행결과 표, 후원자별 금액, 회원 출생 연도를 가린 사본.
  // 연도만 읽히던 2026년 자료 8건에도 회의 날짜를 넣는다(이미 날짜가 있으면 두다).
  if (!(await hasMigration(client, "board-2026-unyeong3-docdates-2026-12-24-v1"))) {
    const url = "/board-files/2026-3-unyeong-hyeopuihoe.hwp";
    const fp = path.join(process.cwd(), "public", "board-files", "2026-3-unyeong-hyeopuihoe.hwp");
    const size = fs.existsSync(fp) ? fs.statSync(fp).size : 0;
    const DATES: [id: number, titleHas: string, date: string][] = [
      [21, "1차 운영협의회", "2026-01-22"], // 26-1차 운영협의회 26.1.22(목)
      [25, "PPT", "2026-03-09"], // 본문에 날짜가 없어 문서의 마지막 저장일
      [24, "2차 운영협", "2026-05-27"],
      [23, "2차 이사회", "2026-06-24"],
      [33, "3차 이사회", "2026-09-10"], // 2026년 3차 정기이사회 26.9.10(목)
      [31, "상생지원위원회", "2026-06-06"], // 본문에 날짜가 없어 문서의 마지막 저장일
      [35, "3차 역대회장", "2026-11-24"],
      [36, "4차 이사회", "2026-12-01"],
    ];
    await client.batch(
      [
        {
          sql: `INSERT INTO posts (kind, title, body, author_id, author_name, pinned, doc_date)
                SELECT 'material', '2026년 3차 운영협의회', ?, NULL, '관리자', 0, '2026-08-26'
                WHERE NOT EXISTS (SELECT 1 FROM posts WHERE title = '2026년 3차 운영협의회')`,
          args: [
            "2026년 8월 26일(수) 3차 운영협의회 자료입니다. 통장사본, 후원자별 금액, 회원 출생 연도 등은 가려서 올렸습니다.",
          ],
        },
        {
          sql: `INSERT INTO post_attachments (post_id, file_url, file_name, file_size, mime, position)
                SELECT id, ?, '26-3차 운영협의회.hwp', ?, 'application/x-hwp', 0 FROM posts
                WHERE title = '2026년 3차 운영협의회'
                  AND NOT EXISTS (SELECT 1 FROM post_attachments WHERE file_url = ?)`,
          args: [url, size, url],
        },
        ...DATES.map(([id, has, date]) => ({
          sql: `UPDATE posts SET doc_date = ?
                WHERE id = ? AND instr(title, ?) > 0 AND (doc_date IS NULL OR trim(doc_date) = '')`,
          args: [date, id, has] as (string | number)[],
        })),
      ],
      "write"
    );
    await markMigration(client, "board-2026-unyeong3-docdates-2026-12-24-v1");
  }

  // 행사 글 3편과 갤러리 앨범 2개 (2026-12-30 사용자 요청) — 영가골프회 결성(2022.3.25),
  // 영가장년회 출범(2026.1.29), 영가골프회 제2대 회장 취임(2026.11.26).
  // 본문·사진 설명은 사용자가 준 〈행사3건 게시추천 최종〉 원고 그대로.
  if (!(await hasMigration(client, "moim-golf-jangnyeon-2026-12-30-v1"))) {
    for (const slug of [
      "8dae-2022-golfhoe-gyeolseong",
      "9dae-2026-jangnyeonhoe-chulbeom",
      "9dae-2026-golfhoe-2dae-chuim",
    ]) {
      await syncArticleFromFile(client, "moim", slug);
    }
    const gfile = path.join(process.cwd(), "content", "gallery", "events-2026.json");
    if (fs.existsSync(gfile)) {
      const events = (
        JSON.parse(fs.readFileSync(gfile, "utf8")) as {
          slug: string; year: number; event_date: string | null; name: string;
          description: string; source: string;
          photos: { url: string; title: string; source: string }[];
        }[]
      ).filter((x) => x.slug === "ev-2026-0129-jangnyeonhoe" || x.slug === "ev-2026-1126-golfhoe");
      for (const e of events) {
        await client.execute({
          sql: `INSERT OR IGNORE INTO photo_categories (name, slug, description, cover_url, position, year, event_date, hidden)
                VALUES (?, ?, ?, ?, 0, ?, ?, 0)`,
          args: [e.name, e.slug, e.description, e.photos[0]?.url ?? null, e.year, e.event_date],
        });
        const found = await client.execute({ sql: "SELECT id FROM photo_categories WHERE slug = ?", args: [e.slug] });
        const cid = Number((found.rows[0] as unknown as { id: number }).id);
        await client.batch(
          e.photos.map((ph, pos) => ({
            sql: `INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility)
                  SELECT ?, ?, ?, ?, ?, ?, 'public'
                  WHERE NOT EXISTS (SELECT 1 FROM photos WHERE category_id = ? AND image_url = ?)`,
            args: [cid, ph.title, ph.source, ph.url, e.event_date ?? String(e.year), pos, cid, ph.url] as (string | number | null)[],
          })),
          "write"
        );
      }
    }
    await markMigration(client, "moim-golf-jangnyeon-2026-12-30-v1");
  }

  // 갤러리 〈영가골프회 첫 월례회〉 앨범에 사용자가 준 사진 1장 추가 (2026-12-30 사용자 요청)
  if (!(await hasMigration(client, "gallery-2022-golf1-photo2-2026-12-30-v1"))) {
    const url = "/archive-photos/gallery/2022/2022-golf1/02.webp";
    await client.execute({
      sql: `INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility)
            SELECT k.id, '영가골프회 첫 월례회', NULL, ?,
                   (SELECT taken_at FROM photos WHERE category_id = k.id ORDER BY position LIMIT 1),
                   (SELECT COALESCE(MAX(position), -1) + 1 FROM photos WHERE category_id = k.id), 'public'
            FROM photo_categories k
            WHERE k.slug = 'ev-2022-golf1'
              AND NOT EXISTS (SELECT 1 FROM photos WHERE category_id = k.id AND image_url = ?)`,
      args: [url, url],
    });
    await markMigration(client, "gallery-2022-golf1-photo2-2026-12-30-v1");
  }

  // 갤러리 〈영가골프회 제2대 회장 취임〉(2026.11.26) 앨범에 사용자가 준 사진 29장 추가 (2026-12-30 사용자 요청).
  // 폴더의 33장 중 4장은 이미 앨범에 있어 뺐다. 상 이름은 사진 속 시상판 글자 그대로.
  if (!(await hasMigration(client, "gallery-2026-1126-golfhoe-more-2026-12-30-v1"))) {
    const gfile = path.join(process.cwd(), "content", "gallery", "events-2026.json");
    if (fs.existsSync(gfile)) {
      const e = (
        JSON.parse(fs.readFileSync(gfile, "utf8")) as {
          slug: string; event_date: string;
          photos: { url: string; title: string; source: string }[];
        }[]
      ).find((x) => x.slug === "ev-2026-1126-golfhoe");
      if (e) {
        await client.batch(
          e.photos.map((ph, pos) => ({
            sql: `INSERT INTO photos (category_id, title, description, image_url, taken_at, position, visibility)
                  SELECT k.id, ?, ?, ?, ?, ?, 'public' FROM photo_categories k
                  WHERE k.slug = ?
                    AND NOT EXISTS (SELECT 1 FROM photos WHERE category_id = k.id AND image_url = ?)`,
            args: [ph.title, ph.source, ph.url, e.event_date, pos, e.slug, ph.url] as (string | number)[],
          })),
          "write"
        );
      }
    }
    await markMigration(client, "gallery-2026-1126-golfhoe-more-2026-12-30-v1");
  }

  // 《영가회 40년사》 자리에 《영가문화》 표지가 들어가 있던 두 곳(이북 '40년사 책자', 연혁 7대 회장 글)을
  // 실제 40년사 표지(永嘉會 四十年史, 교보문고 이미지)로 교체 (2026-12-30 사용자 요청).
  // 《영가문화》 제1집 글·앨범의 표지는 그 책 표지가 맞으므로 건드리지 않는다.
  if (!(await hasMigration(client, "cover-40nyeonsa-2026-12-30-v1"))) {
    const cover = "/archive-photos/books/yeongga-40nyeonsa-cover.webp";
    await client.execute({
      sql: `UPDATE ebooks SET cover_url = ?
            WHERE title = '40년사 책자' AND cover_url LIKE '%/mp1az7rs-00cde481cacd.png'`,
      args: [cover],
    });
    await client.execute({
      sql: `UPDATE articles SET body = REPLACE(body, ?, ?)
            WHERE chapter = 'yeongi' AND slug = '7dae-chuim'`,
      args: ["https://cdn.yeongga.com/articles/mx4y83pn-f85079d66a1b.png", cover],
    });
    await markMigration(client, "cover-40nyeonsa-2026-12-30-v1");
  }

  // 연혁 8대 문상부 회장 글 『영가회보』 발행 재개 항목 — 9-7호 풀이 줄 삭제, 첫 줄은 '…부터 발행'으로 (2026-12-30 사용자 요청)
  if (!(await hasMigration(client, "yeongi-8dae-hoebo-line-2026-12-30-v1"))) {
    await client.execute({
      sql: `UPDATE articles SET body = REPLACE(REPLACE(body, ?, ?), ?, ''), updated_at = CURRENT_TIMESTAMP
            WHERE chapter = 'yeongi' AND slug = '8dae-chuim'`,
      args: [
        "2021년 9월&lt;8-1호&gt;부터 2026년 11월 현재&lt;9-7호&gt; 발행",
        "2021년 9월&lt;8-1호&gt;부터 발행",
        "<p>※영가회보 9-7호는 ‘9대 박대섭 회장 체제에 7번째 발행했다’는 의미임</p>",
      ],
    });
    await markMigration(client, "yeongi-8dae-hoebo-line-2026-12-30-v1");
  }

  // 갤러리 — '연도 미상'·'날짜를 알 수 없는'·'책에 캡션 없음'·'사진 속 현수막'·'편집실 판단' 같은 말을 빼고
  // 사진과 출처만 남긴다 (2026-12-30 사용자 요청). content/gallery/events.json 과 같은 내용.
  if (!(await hasMigration(client, "gallery-plain-captions-2026-12-30-v1"))) {
    const book = "《영가회 40년사》";
    const names: [string, string][] = [
      ["ev-era1-40y-hwabo", "제1대 김해길 회장 시기 사진"],
      ["ev-era2-40y-hwabo", "제2대 류목기 회장 시기 사진"],
      ["ev-undated-40y-hwabo", `${book} 화보`],
    ];
    const descs: [string, string][] = [
      ["ev-era1-40y-hwabo", `${book} 화보 479·484쪽`],
      ["ev-era2-40y-hwabo", `${book} 화보 476~478쪽`],
      ["ev-undated-40y-hwabo", `${book} 화보 489·499쪽`],
      ["ev-2003-1215-bokjuhoe", `${book} 화보 480쪽`],
      ["ev-2008-1125-uljin", `하반기 산업문화 탐방 · ${book} 147쪽, 화보 489쪽`],
      ["ev-2009-cheongnamdae", `${book} 화보 490쪽`],
      ["ev-2009-9gaegyo", `${book} 화보 496쪽`],
      ["ev-2014-0417-junggyeong", `${book} 화보 501쪽`],
      ["ev-2016-hyangwoohoe", `${book} 화보 505쪽`],
      ["ev-2018-1027-9gaegyo", `서울시인재개발원 · ${book} 323쪽, 화보 506~507쪽`],
    ];
    // 긴 말부터 지운다(짧은 말이 긴 말의 앞부분이라서)
    const cutDesc = [
      " · 책에 캡션 없음, 같은 쪽 사진",
      " · 책에 캡션 없음",
      " · 현수막에 연도 없음",
      " · 사진 속 현수막 2003年 4月 15日 永嘉會",
      " · 사진 속 현수막",
    ];
    const cutTitle = [
      " — 사진 속 현수막 〈본부석〉",
      " — 사진 속 간판 〈홍가네 한우 설곰탕〉",
      " (사진 속 현수막)",
    ];
    await client.batch(
      [
        ...names.map(([slug, name]) => ({
          sql: "UPDATE photo_categories SET name = ? WHERE slug = ?",
          args: [name, slug],
        })),
        ...descs.map(([slug, desc]) => ({
          sql: "UPDATE photo_categories SET description = ? WHERE slug = ?",
          args: [desc, slug],
        })),
        ...cutDesc.map((s) => ({
          sql: "UPDATE photos SET description = REPLACE(description, ?, '') WHERE instr(description, ?) > 0",
          args: [s, s],
        })),
        ...cutTitle.map((s) => ({
          sql: "UPDATE photos SET title = REPLACE(title, ?, '') WHERE instr(title, ?) > 0",
          args: [s, s],
        })),
      ],
      "write"
    );
    await markMigration(client, "gallery-plain-captions-2026-12-30-v1");
  }

  // '기타' 앨범 3개는 제목 한 줄만 — 제목 밑 설명을 뺀다 (2026-12-30 사용자 요청). 쪽수는 사진마다 적혀 있다.
  if (!(await hasMigration(client, "gallery-etc-no-desc-2026-12-30-v1"))) {
    await client.execute(
      `UPDATE photo_categories SET description = ''
       WHERE slug IN ('ev-era1-40y-hwabo', 'ev-era2-40y-hwabo', 'ev-undated-40y-hwabo')`
    );
    await markMigration(client, "gallery-etc-no-desc-2026-12-30-v1");
  }

  // 6대 김봉구 회장 재임 시작을 2014.1.1 → 2015.1.9 로 바로잡음 (2026-12-30 사용자 요청)
  // 근거: 《영가회 40년사》 239쪽 "2015년 1월 9일 취임". 끝(2017.5.26)은 285쪽과 맞아 그대로.
  if (!(await hasMigration(client, "6dae-term-2015-2026-12-30-v1"))) {
    const pairs: [string, string][] = [
      ["2014.1.1.~2017.5.26", "2015.1.9.~2017.5.26"],
      ["회장 - 2014~2017", "회장 - 2015~2017"],
      ["김봉구 회장기 (2014~2017)", "김봉구 회장기 (2015~2017)"],
      ["김봉구 회장기(2014~2017)", "김봉구 회장기(2015~2017)"],
    ];
    await client.batch(
      pairs.map(([a, b]) => ({
        sql: `UPDATE articles SET title = REPLACE(title, ?, ?), body = REPLACE(body, ?, ?),
                updated_at = CURRENT_TIMESTAMP
              WHERE instr(title, ?) > 0 OR instr(body, ?) > 0`,
        args: [a, b, a, b, a, a],
      })),
      "write"
    );
    await markMigration(client, "6dae-term-2015-2026-12-30-v1");
  }

  // 시드: 글 (content/articles/<chapter>/*.md → DB 업서트)
  // 한 번 시드된 후에는 cold-start 마다 다시 디스크 스캔하지 않도록 가드
  // 새 콘텐츠 파일이 추가됐을 때만 SEED_FROM_FILES=1 환경변수로 재실행
  // v8: 모임 챕터 84~181번 (1~5대 회장기 정기행사·창립·취임·회칙) 98편 추가
  // v9: 모임 챕터 회장기별 묶음 글 5편 추가 (1~5대 시기 정기행사 모음)
  // v10: 자취 사진 9편 + 연기 3편(기획) + 명사 11편 등 신규 글 추가
  //      (보강된 기존 글의 본문 갱신은 위의 refresh-articles-content-v1 마이그레이션 참조)
  // v11: 2~5대 회장기 자료 기반 모임 글 묶음 추가 — 2대 5편, 3대 5편,
  //      4대 5편, 5대 1차 4편 (5dae-*-munhwasang-8~11 옛 글은 위의
  //      purge-wrong-5dae-munhwasang-v1 마이그레이션이 seeded_deletions
  //      에 등록해 두므로 재시드 시 제외됨).
  // v12: 5대 류종묵 회장기 2차 배치 6편 추가 — 홍영재·김경동 특강,
  //      2013·2014 신년하례(+영가문화상 5회 김희곤), 권영진 대구시장
  //      축하, 연천 탐방.
  // v13: 5대 류종묵 회장기 3차 배치 5편 추가 — 박석무·박세일·김용직
  //      특강, 김광림·류성걸 19대 의원 당선 축하, 2012 서산·아산만
  //      탐방(흥국 공장 견학 포함).
  // v14: 6대 김봉구 회장기 1차 배치 5편 추가 — 2015 신년하례(회장
  //      취임), 중국 사천성(중경·양자강) 탐방, 정부락 교수 〈북한정세
  //      와 남북관계 전망〉, 백두대간 협곡열차·영월 청령포, 2016
  //      신년하례 + 영가문화상 6회(안동 내방가사 보존회).
  // v15: 6대 김봉구 회장기 2차 배치 6편 추가 — 괴산 산막이옛길 + 경북
  //      도청 개청, 회장 영어 특강, 라오스 탐방, 2017 신년하례(회장
  //      유임), 김병렬 교수 독도 특강, 김봉구 회장 사임 + 김계동 7대
  //      회장 선임.
  // v16: 7대 김계동 회장기 1차 배치 5편 추가 — 2017.5.26 회장 취임 +
  //      7.13 이사회, 2017.9.12 정선 5일장, 2017.10.26 권원오 교수
  //      특강 〈어떻게 살 것인가?〉, 2017.11.14 베트남 다낭, 2018.1.5
  //      신년하례(영가회 40년사 제작 천명).
  // v17: 7대 김계동 회장기 2차 배치 3편 추가 — 2018.4.24 김휘동 회원
  //      〈솔바위〉 사진전시회, 2018.5.17 강화도 탐방, 2018.8.30 임시
  //      총회(김봉구 전 회장 감사패 + 신입회원 13명 + 김동기 학술원
  //      회장 〈4차 산업혁명시대〉 특강).
  // v18: 〈향〉 챕터 보강 5편 추가 (10번 분책 〈안동은?〉 미발췌 부분
  //      에서) — 도산서원, 병산서원, 임청각·학봉종택, 안동의 전탑·
  //      석불(법흥사지 칠층전탑·동부동 오층전탑·이천동 마애여래입상),
  //      한국국학진흥원.
  // v19: 〈향〉 챕터 보강 2차 4편 추가 — 안동의 역사 인물(김방경·김자수·
  //      권부·권근·이황·김성일), 태사묘 + 안동향교 + 예안향교, 안동의
  //      박물관(안동민속박물관·하회 세계탈박물관·전통문화콘텐츠박물관),
  //      안동의 자연 명승(안동댐·임하댐·암산유원지·무릉유원지·700년
  //      은행나무·도산온천·학가산온천).
  // v20: 〈사람〉 챕터 보강 5편 추가 — 9번 분책 회원 기고문 저자 가운데
  //      명사 시리즈에 없던 분들의 인물 글: 강민창(재경안동향우회 8대
  //      회장·전 치안본부장, 1972 永嘉회담 연락간사), 김경한(전 법무부
  //      차장·한국법치재단 이사장), 김원(전 서울시립대 부총장), 권기성
  //      (세명대 국제교수·재단이사), 이유택(전 송파구청장·원로회원).
  //      9번 분책의 24편 기고문은 〈글〉 챕터에 이미 모두 들어가 있어,
  //      저자 인물에 대한 〈명사〉 글로 보강.
  // v21: 〈자취〉 챕터 보강 4편 추가 (11번 분책 〈사진으로 보는 영가회
  //      발자취 + 편집후기 + 부록〉에서) — 영가문화상 6회의 자취(1회
  //      안동문화지킴이~6회 안동내방가사보존회), 영가회 입회·탈퇴·
  //      경조사 규정의 자취(7대 김계동 회장기 입회비 30→20만 원 인하),
  //      영가문화상 운영 규정의 자취(2005 제정·2011 개정), 재경 안동
  //      9개 고등학교 친선체육대회(2018.10.27 제44회).
  // v22: 영가회보 8-1호(2022년 겨울호) 5편 PoC 추가 — 문상부 8대 회장
  //      칼럼 〈영가회의 르네상스를 위해 앞장서겠습니다〉(글), 영가희망
  //      포럼 제1차(이희범 전 산자부장관 발제·김휘동 전 안동시장 토론,
  //      2021.11.30)(모임), 영가문화상 지속 선정키로(2022.1.8 이사회,
  //      자취), 영가회 회칙 개정+임원·사무처 구성(자취), 권영세 안동
  //      시장 재발간 축하 메시지(글). 18편 영가회보 아카이빙의 첫 호.
  // v23: 영가회보 8-1호 본격 보강 14편 추가 — 향(서울·부산~안동 1시간대
  //      중앙선 복선화, 고향세법 시행), 자취(월영교 50만 관광객, 영가회보
  //      자취, 풍산·흥국 기획대담, 영가회 40년 ① 영가상록회, 신규회원·
  //      특별회비·부음), 사람(영가 사람들 ① 국담 권태연 안동소주 창업,
  //      하남 류한상 안동문화원장 유고 서화), 글(故 금창태 추모, 김광림
  //      안동 백신산업 메카 회고, 윤병진 통합 결단 촉구, 이동수 혁신과
  //      보수, 김휘동 귀천 〈上〉, 역대회장 5인 재발간 축하, 김대원 수묵
  //      안동, 이유대 안동의 맛 ① 안동국시). 8-1호 총 19편 아카이빙 완료.
  // v24: 영가회보 8-2호(2022년 봄호) 19편 아카이빙 — 향(웰니스 50선,
  //      KTX 서울역 출발, 지방소멸 특별법), 자취(행정통합 조사 58.4%,
  //      영가골프회 출발, 윤석열 안동 공약, 회원 동정, 안동영여서 노래비,
  //      세영그룹 기획대담, 신규회원·세법상식), 사람(안동의 경제인 ②
  //      운치림·윤서환), 글(정종수 상생발전 칼럼, 진평구 도청이전 기고,
  //      김상영 지방소멸, 김휘동 귀천 〈下〉, 이종묵 귀거래사, 권용오
  //      세계정신문화수도, 이유대 안동의 맛 ② 간고등어, 유천 김광원
  //      추모시, 평직 공무원 행복찾기 ①), 모임(예천·안동 상생발전 토론회
  //      6월 개최). 한 호의 큰 그림: 안동·예천 행정통합 조사 + 새 정부 결.
  // v25: 영가회보 8-3호(2022년 여름호) 21편 아카이빙 — 자취(행정통합
  //      급물살, 명예회원 위촉, 김정현 철탑산업훈장, 회원 동정, 안동인구
  //      감소 여전, 시의회 의장단·향우회 체육대회, 영가문화봉사상·지원법
  //      통과·에어플 사과, 영가회 소식 6명+골프회+탐방), 향(안동호반
  //      달빛야행, 예천곤충축제, 고향세법 시행령), 사람(안동의 경제인
  //      ③ 김흥학 신원어패럴), 글(김명호 도청신도시 아킬레스건, 안동의
  //      맛 ③ 안동찜닭, 김희동 정신문화 브랜드, 정창식 45년 사무실
  //      없다니, 김달영 지원법 실효성, 황선석 면단위주택 중과세, 남승룡
  //      안동팔경, 평직공무원 행복찾기 ② 파라과이, 권기성 길상지 〈上〉,
  //      류미향 안동삼베), 모임(권기창 시장 취임, 원로회의 의장 류종묵
  //      추대, 권기창·조은희 당선축하연). 한 호의 큰 그림: 권기창 신임
  //      시장기 출범 + 영가회 명예회원·원로회의·당선축하연의 한 결.
  // v26: 영가회보 8-4호(2022년 가을호) 22편 아카이빙 — 자취(권기창
  //      시장 통합 안되면 도청 별도 분리, 영가문화상 추천·로고 잠정확정,
  //      회원 동정, 기획대담 동방건설, 3대문화권사업 핵심시설 개장,
  //      신규회원 10명+원수첩+BCT 기업탐방), 향(가을 축제, 고향세법
  //      10만→13만), 사람(안동의 경제인 ④ 권용철 한약재), 글(남영찬
  //      안동 선비 혁신DNA, 안동의 맛 ④ 文魚 문어, 권기성 길상지
  //      〈下〉 우직·믿음·무뚝뚝, 권원오의 행복 아카데미 ① 어리석게
  //      살자, 류상영 병역 명문가, 남승룡 안동 3다3무, 평직공무원
  //      행복찾기 ③ 콜롬비아, 춘파 장원석 서예), 모임(2022 영가희망
  //      포럼 200명+권기창·이철우 주제발표, 출향기업·시장 간담회,
  //      류종묵 학생 격려, 문화유적 탐방 10/25-26, 예천군민회·향우회
  //      여름 추억). 한 호 큰 그림: 영가희망포럼이 한 결로 가장 크게.
  // v27: 영가회보 8-5호(2023년 겨울호) 22편 아카이빙 — 자취(통합 논의
  //      후끈, 신규회원·여성 활발, (가칭)영가경제포럼 창립+류종묵 인터뷰,
  //      장원석 참여영가 휘호, 명예회원 2분, 영가문화상·선행상 정광영·
  //      채수남, 선거구 획정·김정호 울진, 안동인구 13만, 유네스코 3대
  //      카테고리, 회원수첩·부회장 4명·연회비 20만, 회원 동정, 고위
  //      공무원 현황, 신규회원·대평산업), 향(고향사랑기부제 1월 시행,
  //      소비기한·만나이, 토끼해·봉제사접빈객), 사람(안동의 경제인 ⑤
  //      정현섭 정미·건축·광업·정치), 글(문상부 신년사, 권용근 특별기고
  //      통합·상생, 안호삼 선비문화·지식인 사회화, 정만규 행복찾기 ④
  //      감사하며 살아가기, 남영찬 선비정신·자원봉사, 김유진 귀농귀촌
  //      돈과 사람, 남승룡 영호루, 안동사투리 핸나 알밥, 안동의 맛 ⑤
  //      안동찜닭 두번째), 모임(정기총회·신년회 7억 모금, 재경향우회
  //      송년의 밤). 한 호 큰 그림: (가칭)영가경제포럼 창립 + 7억 모금.
  // v28: 영가회보 8-6호(2023년 봄호) 21편 아카이빙 — 자취(영가경제연구원
  //      4월 법인설립·5월 토론회, 정기총회, 영가회보 후원인, 예천 민간단체
  //      출범, 시의회 선거구 존속 요구, 농축협 조합장 13명, 회원 동정,
  //      신규회원·윤용성 건강해법), 향(바이오 생명 국가산단, 고향사랑기부
  //      1억원, 법흥 인도교 역사 속으로), 사람(일송 김동삼 만주벌 호랑이,
  //      안동의 경제인 ⑥ 이정석), 글(정광영 영가문화상 인터뷰, 채수남
  //      영가선행상 인터뷰, 유철균 메타버스 정기총회 특강, 안동 습속 세조
  //      성종 호평, 진세준 유연한 지혜와 용기, 권용설 특수성에서 출발해야,
  //      안동의 신비 齋·樓·亭, 남승룡 태사묘 안묘당중수기, 안동의 풍미
  //      ⑥ 上 한우, 정창식 유랑 47년 끝내자, 봄·텃밭 10평). 한 호 큰
  //      그림: 영가경제연구원 법인 설립 + 바이오 국가산단 후보지.
  // v29: 영가회보 8-7호(2023년 여름호) 19편 아카이빙 — 자취(영가회 1억·
  //      향우회 3억 기부 약정, 영가경제연구원 창립기념 세미나(박재범·
  //      이재준), 군위 대구편입 지역구 조정 난항, 상생 행정협의회 협약식,
  //      명예회원 3분, 회원 동정, 허동진 50년 장학, 안동 원도심 동서울행
  //      시외버스, 신규회원·윤용성 폐 건강비법), 향(귀농귀촌 시군 전국
  //      10위), 사람(조영일 시조시인 별세), 글(수구초심 특별기고, 권영찰
  //      떡시루, 임재공 차 한 잔의 생각, 석근 떠난 이 지키는 이, 김희구
  //      여성가산점·정년연장, 권영철 21세기 휴먼르네상스, 권원오 박약회
  //      행복아카데미, 김교식 잃어버린 문화유산, 정재석 정신문화수도
  //      안동향우회, 안동의 풍미 ⑦ 下 한우 국밥육회갈비찜). 한 호 큰
  //      그림: 영가회 1억·향우회 3억 약정 + 영가경제연구원 창립 세미나.
  // v30: 영가회보 8-8호(2023년 가을호) 22편 아카이빙 — 자취(안동·예천
  //      선거구 존속, 영가경제연구원 설립절차 마무리, 서울시·안동시 5개
  //      분야 협력, 명예로운 안동인상 김영식·권영식, 회원 동정, 류목기
  //      2대회장 인터뷰, 고향사랑기부 3억·예천 전국1위, 충녀 실종자
  //      수색, 안동대 국립의대 촉구, 영가회 소식 양배추), 향(안동의 날,
  //      옥동 파크골프장), 모임(투자유치자문위원회 24명, 역대회장 모두
  //      참석 원로 간담회), 글(정종수 칼럼 ②, 김영식·권영식 인터뷰,
  //      이재일 예정된 미래·만들어가는 미래, 김지숙 도농상생, 박근식
  //      안보태세, 권세준 예천 도약 10월, 안동춘추 국망 산하, 김창준
  //      오펜하이머, 청백리 보백당, 왔니껴투어·안동 마, 도재억 백두대간
  //      낙동강 부산영가회). 한 호 큰 그림: 안동·예천 선거구 존속 +
  //      서울안동 5개분야 + 명예로운 안동인상 + 류목기 2대 인터뷰.
  // v31: 영가회보 8-9호~8-13호(2024~2025) 5호 109편 일괄 아카이빙 —
  //      8-9호(2024년 겨울호, 22편): 4.10총선, 이동시 여거위도 휘호,
  //      정기총회 미래 100년 주춧돌, 신년사, 누가뛰나, 회원동정, 안동시
  //      역점사업, 도내2위 예천전국5위, 경북발전협의회, KTX 서울역
  //      연장, 인구 15만2930, 이재범 기업, 이모저모, 노인 26%, 박재범
  //      정신문화, 향우회 송년 1000, 장원석 창립주역, 김국주 지역
  //      대학, 김희동 20세기초 상, 김광식 구국, 퇴계 여성들, 김대원
  //      정자, 안동춘추 시베리아, 류영철 시간나면, 영가회 소식.
  //      8-10호(2024년 봄호, 22편): 김형동 재선, 인구 주춤, 하회 선유
  //      줄불, 명예愛전당, 예천탐방안내, 남영찬 22대국회, 여소야대,
  //      회원동정·부음, 황현택 자전, 농촌학교 폐교, 락고재하회, 교육
  //      발전특구, 신공항철도, 송강미술관, 고재성 출산율, 예천백종원,
  //      안동농협, 권혁수 전통문화, 김원 인터뷰, 권석화 인의예지, 김
  //      승종 중, 조정환 소상공인, 안동춘추 모스크바, 퇴계현판①, 향교,
  //      류영철 하, 영가회 소식.
  //      8-11호(2024년 여름호, 22편): 경북·대구 통합, 인구 881명 증가,
  //      국립경국대 확정, 월영교 1위, 바이오 국가첨단특화단지, 임청각
  //      복원, 재경향우회, 원로 간담회, 회원동정, 이희범 비망록, 탈춤
  //      페스 K-Festival 대상, 임하호둘레길 모음, 함은창 대법원, 3대
  //      특구, 영가회 300명 예천탐방, 김원곤 춘우세우, 권정달 인터뷰,
  //      조용 봉황 예천, 안동춘추 하, 문성하 안동브랜드, 안동춘추
  //      모스크바인연, 류대원 서애, 퇴계현판②, 남승룡 글읽는소리,
  //      영가회 소식.
  //      8-12호(2024년 가을호, 22편): 기업하기좋은도시, 탈춤페스 10/6,
  //      서울 발전전략설명회, 안동장터 서울시청, 사통팔달철도, 경북
  //      문화부·통합제자리, 회원동정, 권한기 노블레스, 답례품다양화,
  //      찜닭소주 33선, 청소년박람회, 이희범 국제질서, 2024바이오엑스포,
  //      스탠포드호텔, 이종훈 원전, 김자숙·권원오, 안동춘추 북풍,
  //      김광식 연어, 안동김씨 명문, 황만수 제도화, 안동유교 23단체,
  //      영가회 소식.
  //      8-13호(2025년 겨울호, 21편): 통합 북부저해, 을사년 휘호,
  //      정기총회 2/7, 2024 영가문화상 차전놀이·선행상 김인근, 문상부
  //      회고 송구, 2024원로간담·송년1000, 권기창 CEO, 회원동정·미술상
  //      진교, KTX 1시간45분, 박정희 동상, 코레일 50% 할인, 차전놀이
  //      대통령상, 김광호 교만필패, 국립의대 국회토론, 산림과학 최우수,
  //      흥국 50주년, 비뚤어진 가치관 인성교육, 금경수·권세준, 권민수
  //      보이차, 안동춘추 만주, 청량산 먹과붓·을사년·권혁배 서예,
  //      이육사 백마탄초인 상, 안동사투리 24회, 영가회 소식.
  //      한 호 큰 그림: 4.10총선 김형동 재선 + 국립경국대 + 바이오
  //      국가첨단특화 + KTX 완전개통 + 흥국 50주년 + 영가문화상 차전.
  // v32: 9권 9호 시즌(2025년 봄~2026년 봄) 5개 호 119편.
  //      9-1호(2025년 봄호, 23편): 박대섭 9대 회장 선임, 정기총회 200,
  //      위임 인사, 자작추, 토계귀향취소, 영가회 소식, 영가탐방 한일,
  //      여유공간 6위, 석전 마리치고, 산불 성금, 권석환 전통 보고,
  //      2025 안동 1300억, 권명문, 청량산 하, 김자숙 시그널, 이재 안동
  //      봉사, 권유경 통합론, 이육사 하, 이재 안동춘추 주식회사,
  //      2026 동아시아 문화도시, 안동 고유 특색, 하회·월영 30선,
  //      미식 Vault 전통주.
  //      9-2호(2025년 여름호, 17편): 산불 극복 한마음, 산불 이후 재건,
  //      박장수 산불 발전, 스카치위스키 안동소주, 서윤희 예술미술,
  //      김지숙 남긴 것, 안동·전주 문화유산, 안동 인구 2년, 3억8000
  //      전달, 부회장 4명, 회원 동정, 이대형 네트워크, 이일영 공준,
  //      영가포럼 1차, 영가포럼 2차 9월, 안동 전통 왔니껴, 영가회 소식.
  //      9-3호(2025년 가을호, 15편): 2차 영가포럼 안동소주, 영가포럼
  //      특집, KBS 위매동, 권민영 의대, 안동·춘추 철도 육로, 안동 기제
  //      묘제, 전통 바른 이해, 산불 특별법, 48년 법인화, 동훈 50년,
  //      경북버스 지원, 회원자랑 김광수, 소주 찜닭 한일, 영가회 소식,
  //      영가회 소식 새출발.
  //      9-4호(2026년 신년호, 36편): 6월 선거 후보 즐비, 통합 건의서
  //      지방시대위, 2026 정기총회, 무이산 탐방 3월, 박대섭 신년사,
  //      명예회원 정원주·이재원, 토계 귀향 3월, 회원 동정, 권기창
  //      시정 방향, KTX 중앙선 증편, 월영진룡유주 브뤼셀 금상, 투자유치
  //      자문위원, 재경향우회 송년·11개 고교 체육, 의대 국립신설 5000,
  //      2025 고향사랑 역대최대, 안동유림 범암인사, 서울광장 왔니껴
  //      안동장터, 21세기 인문가치포럼 12회, 이상혁 엄마 스펙, 정기총회
  //      이모저모, 고고고 도덕살리기, 재경향우회 금경수, 건국훈장,
  //      이상룡 100주년, 천룡종가 김치, 안동 새 역사의 명당, 경북선
  //      안동 진입, 전통주 미래전략, 기로연·양로연, 이상룡·서애·유천,
  //      봉정사 만세루 보물, 장원석 꼭집 사랑방, 도산 고산정 명승,
  //      풍산柳氏 ⑫, 제15회 사투리 부모님, 영가회 소식·겨울철 국.
  //      9-5호(2026년 봄호, 28편): 한일정상회담 안동, 6.3 안동시장
  //      선거 국힘 3명·더민주 단일, 영가청년 출범, 무이산 본고장 탐방,
  //      영남만인소 142년만 광화문, 원로 간담회 2026 상반기, 1차 이사회
  //      9월 영가포럼, 분당일대 회원, 회원동정, 황현득 신간, 정덕영
  //      북부권 심장 양보, MoVi 이동서비스, 류필호 퇴계학 대중화,
  //      김은한 영가청년회, 회재 6회 귀향, 임대식 문화원, 어은 오시도
  //      사투리 버스, 안동향교 정태권령지, 민속주 안동소주 증류주 대상,
  //      상생지원위원회, 김원동 무이산 화재편, 이재독 농지 〈상〉,
  //      장태석 노사 상식, 풍산金氏 八蓮五桂 ⑬, 정수민 무이산 〈상〉,
  //      안동의 맛 ⑭ 가양주, 이아름 자녀 증여, 영가회 소식.
  //      한 호 큰 그림: 9대 박대섭 회장기 + 안동·예천 통합 의지 +
  //      영가청년 출범 + 무이산 해외문화탐방 + 한일정상회담 안동
  //      가시화 + 6.3 안동시장 선거.
  const seedKey = "content-seed-v75";
  const shouldSeed =
    !(await hasMigration(client, seedKey)) ||
    process.env.SEED_FROM_FILES === "1";

  if (shouldSeed) {
  const deletedRows = await client.execute(
    "SELECT chapter, slug FROM seeded_deletions"
  );
  const deletedSet = new Set(
    deletedRows.rows.map((r) => `${r.chapter}::${r.slug}`)
  );

  // 이미 DB 에 있는 글은 시드에서 건너뜀 — INSERT OR IGNORE 만으로는
  // 라운드트립이 누적되어 Vercel 서버리스 타임아웃(504)이 났던 이슈.
  // (chapter, slug) 쌍을 한 번 끌어와 메모리 셋으로 조회.
  const existingRows = await client.execute(
    "SELECT chapter, slug FROM articles"
  );
  const existingSet = new Set(
    existingRows.rows.map((r) => `${r.chapter}::${r.slug}`)
  );

  const articlesDir = path.join(process.cwd(), "content", "articles");
  // 한 건씩 INSERT 하면 글 수백 편에 태그까지 수천 번 왕복이라 함수 시간 제한을 넘긴다.
  // 문장을 모아 batch 로 보내고, 태그는 방금 넣은 글의 id 를 하위 질의로 찾는다.
  type SeedStmt = { sql: string; args: (string | number | null)[] };
  const pending: SeedStmt[] = [];
  const flushSeed = async (force = false) => {
    if (pending.length === 0) return;
    if (!force && pending.length < 200) return;
    const chunk = pending.splice(0, pending.length);
    await client.batch(chunk, "write");
  };

  if (fs.existsSync(articlesDir)) {
    for (const chapterSlug of fs.readdirSync(articlesDir)) {
      const chapterDir = path.join(articlesDir, chapterSlug);
      if (!fs.statSync(chapterDir).isDirectory()) continue;
      for (const file of fs.readdirSync(chapterDir)) {
        if (!file.endsWith(".md")) continue;
        const slug = file.replace(/\.md$/, "");
        const key = `${chapterSlug}::${slug}`;
        // 삭제 차단 목록에 있으면 시딩 건너뜀
        if (deletedSet.has(key)) continue;
        // 이미 DB 에 있으면 시딩 건너뜀 (본문 갱신은 별도 마이그레이션)
        if (existingSet.has(key)) continue;
        const raw = fs.readFileSync(path.join(chapterDir, file), "utf8");
        const { data, content } = matter(raw);
        const v = String(data.visibility ?? "public").toLowerCase();
        const visibility =
          v === "members-only" || v === "members" || v === "private"
            ? "members-only"
            : "public";
        pending.push({
          sql: `INSERT OR IGNORE INTO articles
                (chapter, slug, title, subtitle, author, excerpt, cover, date, visibility, body)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            chapterSlug,
            slug,
            String(data.title ?? slug),
            data.subtitle ? String(data.subtitle) : null,
            data.author ? String(data.author) : null,
            data.excerpt ? String(data.excerpt) : null,
            data.cover ? String(data.cover) : null,
            toIsoDate(data.date),
            visibility,
            content,
          ],
        });

        // 프론트매터 tags → article_tags (INSERT OR IGNORE 멱등)
        const rawTags = data.tags;
        if (rawTags) {
          const tags = String(rawTags)
            .split(",")
            .map((t: string) => t.trim())
            .filter(Boolean);
          for (const tag of tags) {
            pending.push({
              sql: `INSERT OR IGNORE INTO article_tags (article_id, tag)
                    SELECT id, ? FROM articles WHERE chapter = ? AND slug = ?`,
              args: [tag, chapterSlug, slug],
            });
          }
        }
        await flushSeed();
      }
    }
    await flushSeed(true);
  }

  await markMigration(client, seedKey);
  } // ← shouldSeed 끝

  // 시드: 동영상
  const videoCount = (
    await client.execute("SELECT COUNT(*) as n FROM videos")
  ).rows[0].n as number;

  if (videoCount === 0) {
    const insert = (
      kicker: string,
      title: string,
      desc: string,
      url: string,
      featured: 0 | 1,
      pos: number
    ) => {
      const p = parseEmbed(url);
      return client.execute({
        sql: `INSERT INTO videos
              (kicker, title, description, embed_url, provider, video_id, thumbnail_url, featured, position)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          kicker,
          title,
          desc,
          p.embedUrl,
          p.provider,
          p.videoId,
          p.thumbnailUrl,
          featured,
          pos,
        ],
      });
    };

    await insert(
      "이번 호 영상",
      "둘러앉은 자리 — 가을 모임 영상",
      "양평 두물머리 가을 모임에서 회원들이 둘러앉아 나눈 이야기를 짧게 묶었습니다.",
      "https://www.youtube.com/watch?v=2OEL4P1Rz04",
      1,
      1
    );
    await insert(
      "회상 · 자료",
      "1998년 첫 모임 — 흑백 기록",
      "회의 시작이 된 가을 저녁의 흔적. 사진과 짧은 글을 영상으로 엮었습니다.",
      "https://www.youtube.com/watch?v=jfKfPfyJRdk",
      0,
      2
    );
  }

  // 시드: 페이지 배경 (멱등 — INSERT OR IGNORE)
  for (const page of ["home", "archive", "gallery", "search", "videos", "about", "ebooks"]) {
    await client.execute({
      sql: `INSERT OR IGNORE INTO page_backgrounds (page, image_path, opacity, position, active)
            VALUES (?, ?, 0.2, 'center', 0)`,
      args: [page, page === "about" ? "/andong-hahoe-panorama.jpg" : null],
    });
  }
  // about 페이지 배경 활성화
  await client.execute({
    sql: `UPDATE page_backgrounds SET active = 1 WHERE page = 'about' AND image_path IS NOT NULL`,
    args: [],
  });
}

export async function getDb(): Promise<Client> {
  if (_client) {
    if (_initPromise) {
      try {
        await _initPromise;
      } catch (e) {
        // 준비가 한 번 실패했다고 이 인스턴스를 영영 못 쓰게 두면
        // 잠깐의 연결 끊김이 그대로 긴 장애가 된다. 비워 두고 다시 시도한다.
        _client = null;
        _initPromise = null;
        throw e;
      }
    }
    return _client;
  }
  const client = makeClient();
  const p = init(client);
  _client = client;
  _initPromise = p;
  try {
    await p;
  } catch (e) {
    _client = null;
    _initPromise = null;
    throw e;
  }
  return client;
}

// ─── 임베드 URL 파서 ────────────────────────────
export type ParsedEmbed = {
  embedUrl: string;
  provider: "youtube" | "vimeo" | "other";
  videoId: string | null;
  thumbnailUrl: string | null;
};

export function parseEmbed(input: string): ParsedEmbed {
  const url = input.trim();
  const yt = url.match(
    /(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|shorts\/))([\w-]{11})/
  );
  if (yt) {
    const id = yt[1];
    return {
      embedUrl: `https://www.youtube.com/embed/${id}`,
      provider: "youtube",
      videoId: id,
      thumbnailUrl: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    };
  }
  const vm = url.match(/vimeo\.com\/(?:video\/)?(\d+)/);
  if (vm) {
    const id = vm[1];
    return {
      embedUrl: `https://player.vimeo.com/video/${id}`,
      provider: "vimeo",
      videoId: id,
      thumbnailUrl: null,
    };
  }
  return {
    embedUrl: url,
    provider: "other",
    videoId: null,
    thumbnailUrl: null,
  };
}
