// 실행 진입점
//   node src/run.js sample    예시 게시물로 이미지만 만들어 본다
//   node src/run.js check     대기열에 남은 게시물을 모두 검사한다 (올리기 전 점검용)
//   node src/run.js generate  대기열에서 다음 게시물을 꺼내 오늘 올릴 이미지를 만든다
//   node src/run.js publish   만들어 둔 오늘 게시물을 인스타그램에 올린다
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listQueue, loadPost, pendingFiles } from "./generate.js";
import { renderPost } from "./render.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const QUEUE_DIR = path.join(ROOT, "queue");
const HISTORY_PATH = path.join(ROOT, "data", "history.json");
const REPOSTS_DIR = path.join(ROOT, "reposts");
const LOW_QUEUE = 5; // 남은 게시물이 이 개수 이하이면 경고한다

const readJson = async (file) => JSON.parse(await fs.readFile(file, "utf8"));
const writeJson = (file, data) => fs.writeFile(file, JSON.stringify(data, null, 2) + "\n", "utf8");
const exists = (file) => fs.access(file).then(() => true, () => false);

// 한국 시간 기준 오늘 날짜 (YYYY-MM-DD)
const todayKst = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });

async function loadHistory() {
  return (await exists(HISTORY_PATH)) ? readJson(HISTORY_PATH) : [];
}

async function sample(config) {
  const post = await readJson(path.join(ROOT, "sample", "sample-post.json"));
  const outDir = path.join(ROOT, "output", "sample");
  const files = await renderPost(post, { config, outDir, seriesNumber: 1, seed: "sample" });
  console.log(`예시 이미지 ${files.length}장을 만들었습니다: ${outDir}`);
}

// 대기열에 남은 게시물을 전부 읽고 이미지로 만들어 보면서, 올릴 수 없는 게시물을 찾는다.
async function check(config) {
  const pending = await pendingFiles(QUEUE_DIR, await loadHistory());
  if (pending.length === 0) {
    console.log("대기열에 남은 게시물이 없습니다.");
    return;
  }
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "autopost-check-"));
  const failures = [];
  try {
    for (const file of pending) {
      try {
        const post = await loadPost(QUEUE_DIR, file, config);
        await renderPost(post, { config, outDir: path.join(tmpDir, file), seriesNumber: 1, seed: file });
        console.log(`OK    ${file}  ${post.topic}`);
      } catch (error) {
        failures.push(error.message);
        console.log(`실패  ${error.message}`);
      }
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
  console.log(`\n남은 게시물 ${pending.length}개 중 ${pending.length - failures.length}개 정상`);
  if (failures.length > 0) throw new Error(`고쳐야 할 게시물이 ${failures.length}개 있습니다.`);
}

// 표지의 시리즈 번호(예: 세특 설계 03). 대기열 순서에서 같은 시리즈의 몇 번째 주제인지로 정한다.
// 같은 주제를 다시 올리는 파일(예: 001-repost.json)은 원래 파일과 같은 번호를 받는다.
async function seriesNumberOf(file, post) {
  const topics = new Set();
  for (const name of await listQueue(QUEUE_DIR)) {
    let other;
    try {
      other = name === file ? post : await readJson(path.join(QUEUE_DIR, name));
    } catch {
      continue;
    }
    if (other.series === post.series) topics.add(other.topic);
    if (name === file) break;
  }
  return topics.size;
}

async function generate(config, date) {
  const outDir = path.join(ROOT, "output", date);
  const postPath = path.join(outDir, "post.json");
  if (await exists(postPath)) {
    console.log(`${date} 게시물이 이미 만들어져 있어 건너뜁니다.`);
    return;
  }

  const history = await loadHistory();

  // 지난번에 만들어 놓고 올리지 못한 게시물이 있으면(토큰 만료, 일시적 오류 등) 그것부터 다시 올린다.
  let retryFile = null;
  const last = history.at(-1);
  if (last && !(await exists(path.join(ROOT, "output", last.date, "published.json")))) {
    retryFile = last.file;
    history.pop();
    await fs.rm(path.join(ROOT, "output", last.date), { recursive: true, force: true });
    console.log(`${last.date}에 올리지 못한 ${retryFile}을(를) 다시 준비합니다.`);
  }

  const pending = await pendingFiles(QUEUE_DIR, history);
  if (pending.length === 0) {
    throw new Error("대기열에 남은 게시물이 없습니다. queue 폴더에 새 게시물을 추가해 주세요.");
  }
  const file = retryFile && pending.includes(retryFile) ? retryFile : pending[0];
  const post = await loadPost(QUEUE_DIR, file, config);
  const seriesNumber = await seriesNumberOf(file, post);

  const slides = await renderPost(post, { config, outDir, seriesNumber, seed: date });
  await writeJson(postPath, { ...post, date, file, seriesNumber, slides });

  history.push({ date, file, series: post.series, topic: post.topic });
  await fs.mkdir(path.dirname(HISTORY_PATH), { recursive: true });
  await writeJson(HISTORY_PATH, history);
  console.log(`${date} 게시물 준비 완료: ${file} "${post.topic}" (이미지 ${slides.length}장)`);

  const remaining = pending.length - 1;
  if (remaining <= LOW_QUEUE) {
    // GitHub Actions 실행 결과 화면에 경고로 표시된다.
    console.log(`::warning::대기열에 게시물이 ${remaining}개 남았습니다. 새 게시물을 추가해 주세요.`);
  }
}

async function publish(config, date) {
  const outDir = path.join(ROOT, "output", date);
  const postPath = path.join(outDir, "post.json");
  const publishedPath = path.join(outDir, "published.json");
  if (!(await exists(postPath))) {
    throw new Error(`${date} 게시물이 없습니다. 먼저 generate를 실행하세요.`);
  }
  if (await exists(publishedPath)) {
    console.log(`${date} 게시물은 이미 올라가 있어 건너뜁니다.`);
    return;
  }
  const baseUrl = process.env.IMAGE_BASE_URL;
  if (!baseUrl) throw new Error("IMAGE_BASE_URL 환경 변수가 필요합니다.");

  const post = await readJson(postPath);
  const imageUrls = post.slides.map((name) => `${baseUrl.replace(/\/$/, "")}/output/${date}/${name}`);
  const { publishToInstagram } = await import("./publish.js");
  const result = await publishToInstagram({
    imageUrls,
    caption: post.fullCaption,
    handle: config.brand.handle,
  });
  await writeJson(publishedPath, { ...result, publishedAt: new Date().toISOString() });
  console.log(`인스타그램 업로드 완료: ${result.permalink ?? result.id}`);
}

// 다른 프로그램이 미리 만들어 둔 이미지(reposts/<폴더>/01~08.jpg + caption.txt)를 날짜에 맞춰 올린다.
// 어느 날짜에 어느 폴더를 올릴지는 reposts/plan.json 에 적혀 있다.
//   CAROUSEL_MODE=test     컨테이너만 만들고 게시하지 않는다 (API가 이미지를 받는지 확인)
//   CAROUSEL_MODE=publish  실제로 게시한다. plan.json 의 armed 가 true 일 때만.
async function carousel(config, date, mode) {
  const planPath = path.join(REPOSTS_DIR, "plan.json");
  if (!(await exists(planPath))) throw new Error("reposts/plan.json 이 없습니다.");
  const plan = await readJson(planPath);
  const entry = (plan.posts ?? []).find((p) => p.date === date);
  if (!entry) {
    console.log(`${date}에 올릴 게시물이 reposts/plan.json 에 없습니다.`);
    return;
  }
  const dir = path.join(REPOSTS_DIR, entry.folder);
  const publishedPath = path.join(dir, "published.json");
  if (await exists(publishedPath)) {
    console.log(`${date} 게시물(${entry.folder})은 이미 올라가 있어 건너뜁니다.`);
    return;
  }
  if (mode === "publish" && plan.armed !== true) {
    console.log(`::warning::reposts/plan.json 의 armed 가 true 가 아니라 게시하지 않습니다 (${date} ${entry.folder}).`);
    return;
  }
  const baseUrl = process.env.IMAGE_BASE_URL;
  if (!baseUrl) throw new Error("IMAGE_BASE_URL 환경 변수가 필요합니다.");

  const caption = (await fs.readFile(path.join(dir, "caption.txt"), "utf8")).replace(/^﻿/, "").trim();
  const imageUrls = entry.slides.map((name) => `${baseUrl.replace(/\/$/, "")}/reposts/${entry.folder}/${name}`);
  const { publishToInstagram } = await import("./publish.js");
  const result = await publishToInstagram({
    imageUrls,
    caption,
    handle: config.brand.handle,
    publish: mode === "publish",
  });
  if (mode === "publish") {
    await writeJson(publishedPath, { ...result, publishedAt: new Date().toISOString() });
    console.log(`인스타그램 업로드 완료: ${result.permalink ?? result.id}`);
  } else {
    await writeJson(path.join(dir, "test-result.json"), { ...result, imageUrls, testedAt: new Date().toISOString() });
    console.log(`시험 완료: ${entry.folder} 이미지 ${imageUrls.length}장으로 만든 컨테이너 ${result.containerId} 가 FINISHED (게시하지 않음, 24시간 뒤 자동 삭제)`);
  }
}

// 릴스 프로그램의 문구(input\캐러셀\<날짜>.json)로 남색 내지 02~08장을 만들어 그쪽 출력 폴더에 넣는다.
//   node src/run.js inner <회차 시작일> [--days 7] [--in <문구 폴더>] [--out <출력 폴더>]
// 출력: <out>/<날짜>_<요일>/02~08.jpg (+ 01.jpg 가 이미 있으면 _몽타주.jpg 도 다시 만든다)
const WEEKDAY = ["일", "월", "화", "수", "목", "금", "토"];
async function inner(config, args) {
  const batch = args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
  if (!batch) throw new Error("회차 시작일을 적어 주세요. 예: node src/run.js inner 2026-12-11");
  const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const carousel = config.carousel ?? {};
  const days = Number(opt("--days", 7));
  const inDir = opt("--in", carousel.inputDir);
  const outRoot = opt("--out", carousel.outputDir ? path.join(carousel.outputDir, batch) : null);
  if (!inDir || !outRoot) throw new Error("문구 폴더(--in)와 출력 폴더(--out)가 필요합니다. config.json 의 carousel 항목을 확인하세요.");
  // 남색 내지 렌더는 내 PC에서만 쓴다. 여기서 늦게 불러와야 GitHub 쪽 render.js 에 이 기능이 없어도 carousel 명령은 돈다.
  const { renderInner, renderMontage } = await import("./render.js");

  const start = new Date(`${batch}T00:00:00+09:00`);
  let made = 0;
  for (let i = 0; i < days; i++) {
    const day = new Date(start.getTime() + i * 86400000);
    const date = day.toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });
    const src = path.join(inDir, `${date}.json`);
    if (!(await exists(src))) {
      console.log(`${date}  문구 없음 (${src})`);
      continue;
    }
    const content = await readJson(src);
    const weekday = WEEKDAY[new Date(`${date}T12:00:00Z`).getUTCDay()]; // 날짜 자체의 요일
    const outDir = path.join(outRoot, `${date}_${weekday}`);
    const files = await renderInner(content, { config, outDir });
    const hasCover = await exists(path.join(outDir, "01.jpg"));
    const montage = await renderMontage(outDir);
    console.log(`${date}  내지 ${files.length}장 → ${outDir}${hasCover ? "" : "  (표지 01.jpg 없음)"}${montage ? "  +" + montage : ""}`);
    made++;
  }
  console.log(`\n${made}일치 내지를 만들었습니다.`);
}

const command = process.argv[2];
const date = process.env.POST_DATE || todayKst();
const config = await readJson(path.join(ROOT, "config.json"));

try {
  if (command === "sample") await sample(config);
  else if (command === "check") await check(config);
  else if (command === "generate") await generate(config, date);
  else if (command === "publish") await publish(config, date);
  else if (command === "carousel") await carousel(config, date, process.env.CAROUSEL_MODE === "publish" ? "publish" : "test");
  else if (command === "inner") await inner(config, process.argv.slice(3));
  else {
    console.error("사용법: node src/run.js <sample|check|generate|publish|carousel|inner>");
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`실패: ${error.message}`);
  if (process.env.GITHUB_ACTIONS) {
    // GitHub Actions 실행 결과 화면에 오류 내용이 바로 보이도록 표시한다.
    console.log(`::error::${error.message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`);
  }
  process.exitCode = 1;
}
