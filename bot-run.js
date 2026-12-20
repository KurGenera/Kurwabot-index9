'use strict';

const fs = require('fs');
const path = require('path');
const mwnPkg = require('mwn');
const Mwn = mwnPkg.Mwn || mwnPkg;
const { runStableFixes } = require('./fixer');

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const ENABLE_ZHJP = args.includes('--zhjp');
const ENABLE_EN = !args.includes('--no-en');
const RESET_CP = args.includes('--reset');

function getArgNum(prefix, fallback) {
    const found = args.find((a) => a.startsWith(prefix + '='));
    if (!found) return fallback;
    const n = parseInt(found.slice(prefix.length + 1), 10);
    return isNaN(n) ? fallback : n;
}

const LIMIT = getArgNum('--limit', 0);
const DELAY_MS = getArgNum('--delay', 3000);
const MAX_CONSECUTIVE_ERRORS = 5;

const TASKS_FILE = path.join(__dirname, 'tasks.txt');
const CHECKPOINT_FILE = path.join(__dirname, 'checkpoint.json');

if (!fs.existsSync(TASKS_FILE)) {
    console.error('找不到 tasks.txt，请先运行 scan-dump.js 生成任务列表！');
    process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isBotExcluded(wikitext, botUsername) {
    if (/\{\{\s*nobots\s*\}\}/i.test(wikitext)) return true;
    if (/\{\{\s*bots\s*\|\s*allow\s*=\s*none\s*\}\}/i.test(wikitext)) return true;
    if (/\{\{\s*bots\s*\|\s*deny\s*=\s*all\s*\}\}/i.test(wikitext)) return true;
    if (botUsername) {
        const escaped = botUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const denyRe = new RegExp(`\\{\\{\\s*bots\\s*\\|[^}]*deny\\s*=[^}]*\\b${escaped}\\b`, 'i');
        if (denyRe.test(wikitext)) return true;
    }
    return false;
}

function buildEditSummary() {
    const modes = [];
    if (ENABLE_ZHJP) modes.push('中日文日期');
    if (ENABLE_EN) modes.push('英文日期');
    const datePart = modes.length ? `修正参考资料中的${modes.join('与')}格式并` : '';
    return `基于[[维基百科:格式手册/日期和数字|格式手册]]${datePart}清理无效引用参数 (bot)`;
}

async function main() {
    const titles = fs
        .readFileSync(TASKS_FILE, 'utf8')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);

    let cp = { nextIndex: 0, success: 0, skipped: 0, failed: 0 };
    if (!RESET_CP && fs.existsSync(CHECKPOINT_FILE)) {
        try {
            cp = JSON.parse(fs.readFileSync(CHECKPOINT_FILE, 'utf8'));
        } catch (_) {}
    }

    const saveCheckpoint = () => {
        if (!DRY_RUN) {
            fs.writeFileSync(CHECKPOINT_FILE, JSON.stringify(cp, null, 2), 'utf8');
        }
    };

    const username = process.env.WIKI_USER;
    const password = process.env.WIKI_PASSWORD;
    if (!DRY_RUN && (!username || !password)) {
        console.error('请设置环境变量 WIKI_USER 和 WIKI_PASSWORD（使用 Special:BotPasswords 生成的机器人密码）');
        process.exit(1);
    }

    const bot = DRY_RUN
        ? new Mwn({
              apiUrl: 'https://zh.wikipedia.org/w/api.php',
              userAgent: 'MOSNUMBot-DryRun/1.0 (https://zh.wikipedia.org/wiki/User:Kurgenera)'
          })
        : await Mwn.init({
              apiUrl: 'https://zh.wikipedia.org/w/api.php',
              username,
              password,
              userAgent: `MOSNUMBot/1.0 (https://zh.wikipedia.org/wiki/User:${encodeURIComponent(username)})`,
              defaultParams: {
                  maxlag: 5,
                  assert: process.env.NO_BOT_ASSERT ? undefined : 'bot'
              }
          });

    console.log(`任务总数: ${titles.length} | 起始索引: ${cp.nextIndex} | DRY_RUN=${DRY_RUN} | 冷却=${DELAY_MS}ms`);

    let processedThisRun = 0;
    let consecutiveErrors = 0;

    for (let i = cp.nextIndex; i < titles.length; i++) {
        if (LIMIT > 0 && processedThisRun >= LIMIT) {
            console.log(`已达到本次 --limit=${LIMIT} 上限，安全退出。`);
            break;
        }

        const title = titles[i];
        processedThisRun++;

        try {
            if (DRY_RUN) {
                const page = await bot.read(title);
                const text = page.revisions && page.revisions[0] && page.revisions[0].content;
                if (!text) {
                    console.log(`[DRY][跳过-不存在] ${title}`);
                } else if (isBotExcluded(text, username)) {
                    console.log(`[DRY][跳过-nobots] ${title}`);
                } else {
                    const res = runStableFixes(text, { enableZhJp: ENABLE_ZHJP, enableEn: ENABLE_EN });
                    if (!res.hasChanges) {
                        console.log(`[DRY][无改动] ${title}`);
                    } else {
                        console.log(`[DRY][将修改 ${res.changes.length}处] ${title}: ${res.changes.join(' | ')}`);
                    }
                }
            } else {
                const result = await bot.edit(title, (rev) => {
                    if (isBotExcluded(rev.content, username)) {
                        const err = new Error('BOT_EXCLUDED');
                        err.isSkip = true;
                        throw err;
                    }
                    const res = runStableFixes(rev.content, { enableZhJp: ENABLE_ZHJP, enableEn: ENABLE_EN });
                    if (!res.hasChanges) {
                        const err = new Error('NO_CHANGES');
                        err.isSkip = true;
                        throw err;
                    }
                    console.log(`[提交 ${i + 1}/${titles.length}] ${title} (${res.changes.length}处): ${res.changes.slice(0, 3).join(' | ')}`);
                    return {
                        text: res.text,
                        summary: buildEditSummary(),
                        minor: true,
                        bot: true
                    };
                });

                if (result && result.result === 'Success') {
                    cp.success++;
                }
                consecutiveErrors = 0;
                await sleep(DELAY_MS);
            }
        } catch (err) {
            if (err && err.isSkip) {
                console.log(`[跳过-${err.message}] ${title}`);
                cp.skipped++;
                consecutiveErrors = 0;
            } else {
                console.error(`[失败] ${title}:`, err && err.message ? err.message : err);
                cp.failed++;
                consecutiveErrors++;
                if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
                    console.error(`连续异常达到 ${MAX_CONSECUTIVE_ERRORS} 次，已自动停机保护！`);
                    cp.nextIndex = i;
                    saveCheckpoint();
                    process.exit(2);
                }
            }
        }

        cp.nextIndex = i + 1;
        if (i % 10 === 0) saveCheckpoint();
    }

    saveCheckpoint();
    console.log('本次运行结束:', cp);
}

main().catch((e) => {
    console.error('[致命错误]', e);
    process.exit(1);
});