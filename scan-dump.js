'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { runStableFixes } = require('./fixer');

const DEFAULT_DUMP = '/public/dumps/public/zhwiki/latest/zhwiki-latest-pages-articles.xml.bz2';
const args = process.argv.slice(2);
const enableZhJp = args.includes('--zhjp');
const dumpPath = args.find((a) => !a.startsWith('--')) || DEFAULT_DUMP;

if (!fs.existsSync(dumpPath)) {
    console.error(`[错误] 找不到 Dump 文件: ${dumpPath}`);
    process.exit(1);
}

function decodeXmlEntities(str) {
    return str
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

function extractTagText(xml, tagName) {
    const open = `<${tagName}>`;
    const close = `</${tagName}>`;
    const s = xml.indexOf(open);
    if (s === -1) return null;
    const e = xml.indexOf(close, s + open.length);
    if (e === -1) return null;
    return xml.slice(s + open.length, e);
}

function extractRevisionText(pageXml) {
    const idx = pageXml.indexOf('<text');
    if (idx === -1) return '';
    const openEnd = pageXml.indexOf('>', idx);
    if (openEnd === -1) return '';
    if (pageXml[openEnd - 1] === '/') return '';
    const closeIdx = pageXml.indexOf('</text>', openEnd + 1);
    if (closeIdx === -1) return '';
    return decodeXmlEntities(pageXml.slice(openEnd + 1, closeIdx));
}

function openDumpStream(filePath) {
    if (filePath.endsWith('.xml')) {
        return fs.createReadStream(filePath, { encoding: 'utf8' });
    }

    let cmd = null;
    let cmdArgs = [];
    for (const candidate of ['lbzip2', 'bzip2', 'bzcat']) {
        const probe = spawnSync(candidate, ['--help'], { stdio: 'ignore' });
        if (!probe.error) {
            cmd = candidate;
            cmdArgs = candidate === 'bzcat' ? [filePath] : ['-dc', filePath];
            break;
        }
    }

    if (!cmd) {
        console.error('[错误] 当前容器内未找到 lbzip2 / bzip2 / bzcat 解压工具！');
        process.exit(1);
    }

    console.log(`使用解压器: ${cmd}`);
    const proc = spawn(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    proc.stderr.on('data', (d) => {
        const msg = d.toString().trim();
        if (msg) console.error(`[解压输出] ${msg}`);
    });
    proc.stdout.setEncoding('utf8');
    return proc.stdout;
}

const outTasksPath = path.join(__dirname, 'tasks.txt');
const outReportPath = path.join(__dirname, 'scan-report.json');
const tasksStream = fs.createWriteStream(outTasksPath, { encoding: 'utf8' });

const summary = {
    dumpPath,
    options: { enableZhJp, enableEn: true },
    startedAt: new Date().toISOString(),
    totalPagesAllNs: 0,
    totalMainArticles: 0,
    totalRedirectSkipped: 0,
    totalTasksFound: 0,
    totalFixesCount: 0,
    breakdown: {
        useDates: 0,
        jaBook: 0,
        df: 0,
        enDate: 0,
        zhDate: 0
    }
};

let buffer = '';
const startMs = Date.now();

console.log(`开始流式扫描 Dump: ${dumpPath}`);
const stream = openDumpStream(dumpPath);

stream.on('data', (chunk) => {
    buffer += chunk;
    let offset = 0;

    while (true) {
        const start = buffer.indexOf('<page>', offset);
        if (start === -1) break;
        const end = buffer.indexOf('</page>', start + 6);
        if (end === -1) {
            offset = start;
            break;
        }

        const pageXml = buffer.slice(start, end + 7);
        offset = end + 7;

        summary.totalPagesAllNs++;

        const ns = extractTagText(pageXml, 'ns');
        if (ns !== '0') continue;

        if (pageXml.includes('<redirect ')) {
            summary.totalRedirectSkipped++;
            continue;
        }

        summary.totalMainArticles++;

        const rawTitle = extractTagText(pageXml, 'title');
        if (!rawTitle) continue;
        const title = decodeXmlEntities(rawTitle);
        const text = extractRevisionText(pageXml);
        if (!text) continue;

        const res = runStableFixes(text, { enableZhJp, enableEn: true });
        if (res.hasChanges) {
            summary.totalTasksFound++;
            summary.totalFixesCount += res.changes.length;
            summary.breakdown.useDates += res.stats.useDates;
            summary.breakdown.jaBook += res.stats.jaBook;
            summary.breakdown.df += res.stats.df;
            summary.breakdown.enDate += res.stats.enDate;
            summary.breakdown.zhDate += res.stats.zhDate;
            tasksStream.write(title + '\n');
        }

        if (summary.totalMainArticles % 50000 === 0) {
            const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(1);
            console.log(
                `[进度 ${elapsedSec}s] 已扫主条目: ${summary.totalMainArticles.toLocaleString()} | 命中任务: ${summary.totalTasksFound.toLocaleString()} 篇 (en=${summary.breakdown.enDate}, df=${summary.breakdown.df}, useDates=${summary.breakdown.useDates}, 和/洋書=${summary.breakdown.jaBook})`
            );
        }
    }

    if (offset > 0) {
        buffer = buffer.slice(offset);
    }
});

stream.on('end', () => {
    tasksStream.end(() => {
        summary.finishedAt = new Date().toISOString();
        summary.elapsedSeconds = Number(((Date.now() - startMs) / 1000).toFixed(2));
        fs.writeFileSync(outReportPath, JSON.stringify(summary, null, 2), 'utf8');
        console.log('全站扫描完成！');
        console.log(JSON.stringify(summary, null, 2));
    });
});

stream.on('error', (err) => {
    console.error('[流读取错误]', err);
    process.exit(1);
});