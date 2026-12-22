'use strict';

const MONTH_MAP = {
    january: 1, jan: 1,
    february: 2, feb: 2,
    march: 3, mar: 3,
    april: 4, apr: 4,
    may: 5,
    june: 6, jun: 6,
    july: 7, jul: 7,
    august: 8, aug: 8,
    september: 9, sep: 9, sept: 9,
    october: 10, oct: 10,
    november: 11, nov: 11,
    december: 12, dec: 12
};

const EN_DAY_MONTH_YEAR_RE = /^(\d{1,2})\s+([A-Za-z]+)\.?(?:\s*,\s*|\s+)(\d{4})$/;
const EN_MONTH_DAY_YEAR_RE = /^([A-Za-z]+)\.?\s+(\d{1,2})(?:\s*,\s*|\s+)(\d{4})$/;
const DATE_PARAM_KEY_RE = /^(?:(?:access|archive|publication|orig|air|lay|pmc-embargo|doi-broken)-?)?date$/i;

function isCitationTemplateName(rawName) {
    const name = rawName.replace(/[\s_]+/g, ' ').trim().toLowerCase();
    if (name === 'citation' || name === 'cite') return true;
    if (/^cite[\s-]/.test(name)) {
        const excluded = new Set(['cite check', 'cite needed', 'cite-needed', 'cite this page']);
        return !excluded.has(name);
    }
    return false;
}

function isUseDmyMdyTemplateName(rawName) {
    const name = rawName.replace(/[\s_]+/g, ' ').trim().toLowerCase();
    return /^use (?:dmy|mdy) dates$/.test(name);
}

function isValidYMD(y, m, d) {
    const year = parseInt(y, 10);
    const month = parseInt(m, 10);
    const day = parseInt(d, 10);
    if (year < 1000 || year > 2999 || month < 1 || month > 12 || day < 1 || day > 31) {
        return false;
    }
    const dt = new Date(Date.UTC(year, month - 1, day));
    return dt.getUTCFullYear() === year &&
        dt.getUTCMonth() === month - 1 &&
        dt.getUTCDate() === day;
}

function convertEnglishDate(coreVal) {
    let year, monthStr, day;
    let m = coreVal.match(EN_DAY_MONTH_YEAR_RE);
    if (m) {
        day = m[1];
        monthStr = m[2];
        year = m[3];
    } else {
        m = coreVal.match(EN_MONTH_DAY_YEAR_RE);
        if (!m) return null;
        monthStr = m[1];
        day = m[2];
        year = m[3];
    }

    const monthNum = MONTH_MAP[monthStr.toLowerCase()];
    if (!monthNum || !isValidYMD(year, monthNum, day)) {
        return null;
    }
    return `${year}-${String(monthNum).padStart(2, '0')}-${String(parseInt(day, 10)).padStart(2, '0')}`;
}

function scanWikitextTargets(text) {
    const len = text.length;
    let i = 0;
    const stack = [];
    let linkDepth = 0;
    let tripleBraceDepth = 0;
    const paramRanges = [];
    const deadTemplateRanges = [];

    const startParamIfCite = (pos) => {
        if (stack.length > 0 && linkDepth === 0) {
            const top = stack[stack.length - 1];
            if (top.isCite) {
                if (top.currentParamStart !== -1) {
                    paramRanges.push({ start: top.currentParamStart, end: pos });
                }
                top.currentParamStart = pos;
            }
        }
    };

    const closeParamIfCite = (pos) => {
        if (stack.length > 0) {
            const top = stack[stack.length - 1];
            if (top.isCite && top.currentParamStart !== -1) {
                paramRanges.push({ start: top.currentParamStart, end: pos });
                top.currentParamStart = -1;
            }
        }
    };

    while (i < len) {
        if (text.startsWith('<!--', i)) {
            const endComment = text.indexOf('-->', i + 4);
            i = endComment === -1 ? len : endComment + 3;
            continue;
        }

        if (text[i] === '<') {
            const tagMatch = text.slice(i).match(/^<(nowiki|pre|syntaxhighlight|source|math)(?:\s[^>]*)?>/i);
            if (tagMatch) {
                const closeRegex = new RegExp(`</${tagMatch[1]}\\s*>`, 'i');
                const afterOpen = i + tagMatch[0].length;
                const closeMatch = text.slice(afterOpen).match(closeRegex);
                i = closeMatch ? afterOpen + closeMatch.index + closeMatch[0].length : len;
                continue;
            }
        }

        if (text.startsWith('{{{', i)) {
            tripleBraceDepth++;
            i += 3;
            continue;
        }
        if (tripleBraceDepth > 0 && text.startsWith('}}}', i)) {
            tripleBraceDepth--;
            i += 3;
            continue;
        }

        if (text.startsWith('{{', i)) {
            let nameEnd = i + 2;
            while (nameEnd < len) {
                if (text[nameEnd] === '|' || text.startsWith('}}', nameEnd) || text.startsWith('<!--', nameEnd) || text.startsWith('{{', nameEnd)) {
                    break;
                }
                nameEnd++;
            }
            const rawName = text.slice(i + 2, nameEnd);
            stack.push({
                start: i,
                isCite: isCitationTemplateName(rawName),
                isUseDates: isUseDmyMdyTemplateName(rawName),
                currentParamStart: -1
            });
            i += 2;
            continue;
        }

        if (text.startsWith('}}', i)) {
            if (stack.length > 0) {
                closeParamIfCite(i);
                const top = stack.pop();
                if (top.isUseDates) {
                    let end = i + 2;
                    const lineBeforeStart = text.lastIndexOf('\n', top.start - 1);
                    const prefixOnLine = text.slice(lineBeforeStart + 1, top.start);
                    if (/^[ \t]*$/.test(prefixOnLine)) {
                        const nlMatch = text.slice(end).match(/^[ \t]*\r?\n/);
                        if (nlMatch) {
                            end += nlMatch[0].length;
                        }
                    }
                    deadTemplateRanges.push({ start: top.start, end });
                }
                i += 2;
                continue;
            }
        }

        if (text.startsWith('[[', i)) {
            linkDepth++;
            i += 2;
            continue;
        }
        if (text.startsWith(']]', i)) {
            if (linkDepth > 0) linkDepth--;
            i += 2;
            continue;
        }

        if (text[i] === '|') {
            startParamIfCite(i);
            i += 1;
            continue;
        }

        i++;
    }

    return { paramRanges, deadTemplateRanges };
}

function runStableFixes(originalText, options = { enableZhJp: false, enableEn: true }) {
    const { paramRanges, deadTemplateRanges } = scanWikitextTargets(originalText);
    const edits = [];
    const changeDetails = [];
    const stats = { useDates: 0, jaBook: 0, df: 0, enDate: 0, zhDate: 0 };

    // 1. 死代码：{{use dmy/mdy dates}}
    /*
    for (const dt of deadTemplateRanges) {
        edits.push({ start: dt.start, end: dt.end, replacement: '' });
        changeDetails.push(`${originalText.slice(dt.start, dt.end).trim()} -> [死代码移除]`);
        stats.useDates++;
    }
        */

    // 2. Cite / Citation 内部参数
    for (const range of paramRanges) {
        const rawParam = originalText.slice(range.start, range.end);

        // 死代码：|和書 / |洋書
        if (/^\|\s*(?:1\s*=\s*)?(?:和書|洋書)\s*$/i.test(rawParam)) {
            edits.push({ start: range.start, end: range.end, replacement: '' });
            changeDetails.push(`${rawParam.trim()} -> [死代码移除]`);
            stats.jaBook++;
            continue;
        }

        const kvMatch = rawParam.match(/^(\|\s*)([^=\s][^=]*?)(\s*=\s*)([\s\S]*)$/);
        if (!kvMatch) continue;

        const prefix = kvMatch[1];
        const keyRaw = kvMatch[2];
        const eqPart = kvMatch[3];
        const valRaw = kvMatch[4];
        const keyClean = keyRaw.trim().toLowerCase();

        // 死代码：|df=...
        if (keyClean === 'df') {
            const dfValMatch = valRaw.match(/^([\s\S]*?)(\s*(?:<!--[\s\S]*?-->\s*)*)$/);
            const dfCore = dfValMatch ? dfValMatch[1].trim() : valRaw.trim();
            if (/^[\w-]*$/.test(dfCore)) {
                edits.push({ start: range.start, end: range.end, replacement: '' });
                changeDetails.push(`${rawParam.trim()} -> [死代码移除df]`);
                stats.df++;
                continue;
            }
        }

        if (!DATE_PARAM_KEY_RE.test(keyClean)) continue;

        const valMatch = valRaw.match(/^([\s\S]*?)(\s*(?:<!--[\s\S]*?-->\s*)*)$/);
        const coreVal = valMatch[1].trim();
        const trailing = valMatch[2];
        if (!coreVal) continue;

        let newCoreVal = coreVal;
        let hitType = null;

        if (options.enableZhJp) {
            const zhMatch = newCoreVal.match(/^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日$/);
            if (zhMatch && isValidYMD(zhMatch[1], zhMatch[2], zhMatch[3])) {
                newCoreVal = `${zhMatch[1]}-${zhMatch[2].padStart(2, '0')}-${zhMatch[3].padStart(2, '0')}`;
                hitType = 'zhDate';
            }
        }

        if (options.enableEn && newCoreVal === coreVal) {
            const converted = convertEnglishDate(coreVal);
            if (converted && converted !== coreVal) {
                newCoreVal = converted;
                hitType = 'enDate';
            }
        }

        if (newCoreVal !== coreVal) {
            const replacement = `${prefix}${keyRaw}${eqPart}${newCoreVal}${trailing}`;
            edits.push({ start: range.start, end: range.end, replacement });
            changeDetails.push(`|${keyRaw.trim()}=${coreVal} -> ${newCoreVal}`);
            if (hitType) stats[hitType]++;
        }
    }

    edits.sort((a, b) => a.start - b.start);
    let resultText = '';
    let cursor = 0;
    for (const edit of edits) {
        if (edit.start < cursor) continue;
        resultText += originalText.slice(cursor, edit.start) + edit.replacement;
        cursor = edit.end;
    }
    resultText += originalText.slice(cursor);

    return {
        hasChanges: resultText !== originalText,
        text: resultText,
        changes: changeDetails,
        stats
    };
}

module.exports = {
    runStableFixes,
    scanWikitextTargets,
    convertEnglishDate
};