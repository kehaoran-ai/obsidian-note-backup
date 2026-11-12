/**
 * [INPUT]: 笔记库里 .git/config 的文本，api 的 GitHubApi，remote 的 REPO_NAME
 * [OUTPUT]: parseGitRemote 从 .git/config 读出 GitHub 上的 owner/repo；findExisting 找原来的备份：先看 .git/config，再看打过标签的仓库，判定能用 / 被组织挡住 / 不算；markBackup 给接上的原有仓库打标签；TOPIC 标签名
 * [POS]: github 的「认出已有备份」。用户原来用 Obsidian Git 之类同步过的，接着用他原来的仓库，不另建；仓库在组织里被挡住时明说并给批准入口(老板 2026-10-29 拍板)。
 *        手机上没有 .git，靠电脑接上时打的仓库标签认出同一份(老板 2026-11-12 拍板，P-332)。插件自己建的 obsidian-notes-backup 不打标签，openBackup 按名字就找得到
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import type { GitHubApi } from "./api";
import { CLIENT_ID } from "./auth";
import { GitHubRemote, REPO_NAME } from "./remote";

/** 接上的原有仓库打这个 GitHub 主题标签，别的设备登录时按它找 */
export const TOPIC = "obsidian-note-backup";
/* 按最近推送排，翻这么多页还没有就算没有；打过标签的仓库常在推，排在前面 */
const LIST_PAGES = 3;

/** 只认 origin 指向 github.com 的；地址里夹着的账号密码一律不读 */
export function parseGitRemote(config: string): { owner: string; repo: string } | null {
  let inOrigin = false;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    const sec = line.match(/^\[(.+)\]$/);
    if (sec) {
      inOrigin = /^remote\s+"origin"$/.test(sec[1]);
      continue;
    }
    if (!inOrigin) continue;
    const m = line.match(/^url\s*=\s*(.+)$/);
    if (!m) continue;
    const url = m[1].trim();
    const hit =
      url.match(/^(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i) ??
      url.match(/^[^@/]+@github\.com:([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
    return hit ? { owner: hit[1], repo: hit[2] } : null;
  }
  return null;
}

/** 用户在这里给组织批准(Grant)或申请(Request)「笔记备份」的访问 */
export const APPROVE_URL = `https://github.com/settings/connections/applications/${CLIENT_ID}`;

export type Existing =
  /** from：git 是笔记库 .git 记着的，mark 是别的设备接上时打过标签的 */
  | { kind: "ok"; remote: GitHubRemote; full: string; from: "git" | "mark" }
  /** 仓库在组织里，组织还没批准「笔记备份」，读不到 */
  | { kind: "blocked"; org: string; full: string };

type Repo = { full_name: string; default_branch: string; private: boolean; permissions?: { push?: boolean }; topics?: string[] };

/** 私有、当前账号能写才接着用 */
const usable = (repo: Repo) => repo.private && !!repo.permissions?.push;

async function open(api: GitHubApi, repo: Repo, from: "git" | "mark"): Promise<Existing> {
  const [owner, name] = repo.full_name.split("/");
  const remote = new GitHubRemote(api, owner, name, repo.default_branch || "main");
  if (!(await remote.head())) await remote.init();
  return { kind: "ok", remote, full: repo.full_name, from };
}

/**
 * 笔记库 .git 记着的仓库。
 * 仓库在、私有、当前账号能写：接着用。
 * 读不到但主人是组织：多半是组织没批准第三方应用(GitHub 组织默认挡着)，明说，给批准入口。
 * 其余(公开、只读、个人账号下读不到、不是 GitHub)：当作没有。
 */
async function fromGit(api: GitHubApi, config: string | null): Promise<Existing | null> {
  const r = config ? parseGitRemote(config) : null;
  if (!r) return null;
  const full = `${r.owner}/${r.repo}`;
  const res = await api.raw("GET", `/repos/${full}`);
  if (res.status === 403 && /OAuth App access restrictions|organization has enabled/i.test(res.text)) return { kind: "blocked", org: r.owner, full };
  if (res.status === 404 || res.status === 403) {
    /* 组织里的私有仓库被挡时 GitHub 有时直接回 404；主人是组织就当被挡 */
    const owner = await api.json<{ type: string }>("GET", `/users/${r.owner}`, undefined, [404]);
    return owner?.type === "Organization" ? { kind: "blocked", org: r.owner, full } : null;
  }
  if (res.status !== 200) return null;
  const repo = JSON.parse(res.text) as Repo;
  return usable(repo) ? open(api, repo, "git") : null;
}

/** 别的设备接上时打过标签的仓库。几份都打了标签(几个笔记库各有一份)，取最近推送的那份，用户在确认屏还能另建 */
async function fromMark(api: GitHubApi): Promise<Existing | null> {
  for (let page = 1; page <= LIST_PAGES; page++) {
    /* 列不出来(403、404)当作没有，照旧走新建；没网照样抛，登录页会让重试 */
    const list = await api.json<Repo[]>("GET", `/user/repos?sort=pushed&per_page=100&page=${page}`, undefined, [403, 404]);
    if (!list?.length) return null;
    const hit = list.find((r) => r.topics?.includes(TOPIC) && usable(r));
    if (hit) return open(api, hit, "mark");
    if (list.length < 100) return null;
  }
  return null;
}

/** 找原来的备份：先看 .git/config，再看打过标签的仓库。都没有返回 null，走 openBackup(按名字找插件建的那份，没有就新建) */
export async function findExisting(api: GitHubApi, config: string | null): Promise<Existing | null> {
  return (await fromGit(api, config)) ?? (await fromMark(api));
}

/**
 * 给接上的原有仓库打标签，别的设备(手机上没有 .git)登录时认得出。
 * 插件自己建的那份不打：按名字就找得到，打了反而会和原有仓库抢。
 * 打不上(组织仓库、没有管理权限)不报错，下次启动再试；返回打没打上。
 */
export async function markBackup(api: GitHubApi, owner: string, repo: string): Promise<boolean> {
  if (repo === REPO_NAME) return true;
  try {
    const t = await api.json<{ names: string[] }>("GET", `/repos/${owner}/${repo}/topics`);
    const names = t?.names ?? [];
    if (names.includes(TOPIC)) return true;
    await api.json("PUT", `/repos/${owner}/${repo}/topics`, { names: [...names, TOPIC] });
    return true;
  } catch {
    return false;
  }
}
