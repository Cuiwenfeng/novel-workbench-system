// 全书健康体检仪表盘 API（零 AI Token，实时扫描全库一致性 / 伏笔 / 人物 / 利率 / 字数 / 快照覆盖）
import { Router } from 'express';
import { loadProjectData } from '../services/data.js';
import { runDeterministicLint } from '../services/qualityGate.js';
import { runBookLint } from '../services/bookLint.js';
import { extractArithmeticHints } from '../services/context.js';
import { asyncH, countWords } from '../utils.js';
import { getProjectStyle } from '../services/styleGuide.js';

const router = Router({ mergeParams: true });

router.get(
  '/audit',
  asyncH(async (req, res) => {
    const p = req.project;
    const st = await getProjectStyle(p._id, p);
    const data = await loadProjectData(p._id);
    const chapters = data.chapters || [];
    const characters = data.characters || [];
    const foreshadow = data.foreshadow || [];
    const memory = data.memory || [];

    const idxOf = new Map(chapters.map((c, i) => [c.id, i]));
    const titleOf = new Map(chapters.map((c) => [c.id, c.title]));

    // 1) 逐章体检（字数 / 摘要 / 事实快照 / 代码级硬校验）
    let latestWrittenIdx = -1;
    let totalWrittenWords = 0;
    let lintCleanCount = 0;
    let snapshotCount = 0;
    let summaryCount = 0;
    let outlineCount = 0;

    const chapterReports = chapters.map((c, idx) => {
      const text = String(c.content || '').trim();
      const wc = countWords(text);
      const hasContent = wc > 0;
      const hasOutline = !!String(c.outline || '').trim();
      const hasSummary = !!String(c.summary || '').trim();
      const hasSnapshot = !!(c.stateSnapshot && typeof c.stateSnapshot === 'object');
      if (hasOutline) outlineCount++;
      if (hasSummary) summaryCount++;
      if (hasContent) {
        latestWrittenIdx = idx;
        totalWrittenWords += wc;
        if (hasSnapshot) snapshotCount++;
      }
      const lint = hasContent
        ? runDeterministicLint(text, {
            era: p.era,
            style: st,
            chapterDate: (c.stateSnapshot && c.stateSnapshot.time) || '',
          })
        : null;
      if (lint && lint.highCount === 0 && lint.medCount === 0) lintCleanCount++;
      // 文风类 med（长句/模板词）与内容类 med 分开统计：旧书文风习惯不应把健康分一票扣死（2026-12-31）
      const medHits = lint ? lint.hits.filter((h) => h.severity === 'med') : [];
      const styleMed = medHits.filter((h) => h.type === 'style' || h.type === 'ai_flavor').length;
      const contentMed = medHits.length - styleMed;

      const minOk = Math.max(1200, st.chapterWords - 600);
      const maxOk = st.targetWords + 600;
      let wordStatus = 'empty';
      if (wc > 0 && wc < minOk) wordStatus = 'short';
      else if (wc >= minOk && wc <= maxOk) wordStatus = 'ok';
      else if (wc > maxOk) wordStatus = 'long';

      return {
        id: c.id,
        order: idx + 1,
        title: c.title,
        status: c.status,
        wordCount: wc,
        wordStatus,
        hasSummary,
        hasSnapshot,
        lintHigh: lint ? lint.highCount : 0,
        lintMed: lint ? lint.medCount : 0,
        lintMedContent: contentMed,
        lintMedStyle: styleMed,
        lintLow: lint ? lint.hits.filter((h) => h.severity === 'low').length : 0,
        topHits: lint ? lint.hits.slice(0, 4).map((h) => ({ severity: h.severity, type: h.type, msg: h.msg })) : [],
      };
    });

    const writtenChapters = chapterReports.filter((c) => c.wordCount > 0);
    const avgWords = writtenChapters.length ? Math.round(totalWrittenWords / writtenChapters.length) : 0;

    // 1b) 全书级防御巡检（跨章复述 / 习惯性模板词 / 超长句 / 相对时间短语 / 元数据完整性）
    const bookLint = runBookLint({
      project: { title: p.title || '' },
      chapters: chapters.map((c, i) => ({
        order: i + 1,
        title: c.title,
        status: c.status,
        content: c.content,
        outline: c.outline,
        summary: c.summary,
        stateSnapshot: c.stateSnapshot,
      })),
      style: st,
    });
    const crossByLater = new Map();
    for (const r of bookLint.crossRepeats) {
      const k = r.later.order;
      crossByLater.set(k, (crossByLater.get(k) || 0) + 1);
    }
    for (const rep of chapterReports) {
      const cr = crossByLater.get(rep.order) || 0;
      rep.crossRepeatCount = cr;
      rep.lintHigh += cr;
    }

    // 2) 伏笔回收雷达（未回收伏笔距最新已写章多远）
    const foreshadowAlerts = foreshadow
      .filter((f) => f.status === '未回收')
      .map((f) => {
        const pIdx = idxOf.has(f.plantedChapter) ? idxOf.get(f.plantedChapter) : -1;
        const rIdx = idxOf.has(f.payoffChapter) ? idxOf.get(f.payoffChapter) : -1;
        const pLabel = String(f.plantedLabel || '').trim();
        const rLabel = String(f.payoffLabel || '').trim();
        const gapFromLatest = pIdx >= 0 && latestWrittenIdx >= pIdx ? latestWrittenIdx - pIdx : null;
        let level = 'ok';
        let hint = '';
        if (rIdx >= 0 && latestWrittenIdx >= 0) {
          if (rIdx < latestWrittenIdx) {
            level = 'overdue';
            hint = `计划于「${titleOf.get(f.payoffChapter)}」回收，已超过 ${latestWrittenIdx - rIdx} 章`;
          } else if (rIdx === latestWrittenIdx || rIdx === latestWrittenIdx + 1) {
            level = 'due';
            hint = `即将在「${titleOf.get(f.payoffChapter)}」回收`;
          }
        } else if (rIdx < 0) {
          if (rLabel) {
            level = 'planned';
            hint = `计划于「${rLabel}」回收（章节尚待写到）`;
          } else {
            level = 'no_payoff';
            hint = gapFromLatest !== null && gapFromLatest >= 8 ? `已埋设 ${gapFromLatest} 章未设回收章` : '尚未指定计划回收章';
          }
        }
        return {
          id: f.id,
          title: f.title,
          plantedChapterId: f.plantedChapter || '',
          plantedTitle: titleOf.get(f.plantedChapter) || pLabel,
          plantedLabel: pLabel,
          payoffChapterId: f.payoffChapter || '',
          payoffTitle: titleOf.get(f.payoffChapter) || rLabel,
          payoffLabel: rLabel,
          gapFromLatest,
          level,
          hint,
        };
      });

    // 3) 人物出场频次 & 「在场却长期失踪」提醒（多线长篇按 ≥12 章判定，且正确拆分多别称）
    const characterAlerts = characters.map((ch) => {
      const names = [ch.name, ...String(ch.alias || '').split(/[\/、,，；;\s]+/)]
        .map((s) => String(s || '').replace(/（[^）]*）|\([^)]*\)/g, '').trim())
        .filter((s) => s.length >= 2);
      let appearances = 0;
      let lastSeenIdx = -1;
      for (let i = 0; i < chapters.length; i++) {
        const body = String(chapters[i].content || '');
        if (!body.trim()) continue;
        if (names.some((n) => body.includes(n))) {
          appearances++;
          lastSeenIdx = i;
        }
      }
      const gapSinceLast = lastSeenIdx >= 0 && latestWrittenIdx >= lastSeenIdx ? latestWrittenIdx - lastSeenIdx : null;
      const mia = ch.status === '在场' && writtenChapters.length >= 12 && appearances > 0 && gapSinceLast !== null && gapSinceLast >= 12;
      return {
        id: ch.id,
        name: ch.name,
        role: ch.role || '',
        status: ch.status || '在场',
        appearances,
        lastSeenTitle: lastSeenIdx >= 0 ? chapters[lastSeenIdx].title : '',
        gapSinceLast,
        mia,
      };
    });

    // 4) 单章内利率 / 数值冲突扫描（逐章检测，避免不同卷不同借贷利率被误报成全书冲突）
    const arithmeticWarnings = [];
    for (const c of chapters) {
      const chunk = [c.outline || '', c.summary || ''].filter(Boolean).join('\n');
      if (!chunk) continue;
      for (const w of extractArithmeticHints(chunk)) {
        if (w.includes('多种月息数值')) arithmeticWarnings.push(`[${c.title}] ${w}`);
      }
    }

    // 5) 综合健康分（0-100，按已写章节比例归一化，避免章数增长导致线性扣爆）
    let healthScore = 100;
    const totalLintHigh = chapterReports.reduce((s, c) => s + c.lintHigh, 0);
    const totalLintMed = chapterReports.reduce((s, c) => s + c.lintMed, 0);
    const totalLintMedContent = chapterReports.reduce((s, c) => s + (c.lintMedContent || 0), 0);
    const totalLintMedStyle = chapterReports.reduce((s, c) => s + (c.lintMedStyle || 0), 0);
    const overdueFs = foreshadowAlerts.filter((f) => f.level === 'overdue').length;
    const rateConflict = arithmeticWarnings.length > 0 ? 1 : 0;
    const denom = Math.max(10, writtenChapters.length);
    healthScore -= Math.min(35, Math.round((totalLintHigh / denom) * 80));
    healthScore -= Math.min(18, Math.round((totalLintMedContent / denom) * 25));
    healthScore -= Math.min(4, Math.round((totalLintMedStyle / denom) * 6)); // 长句/模板词等文风 med 只小幅扣分
    healthScore -= Math.min(18, overdueFs * 6);
    healthScore -= rateConflict * 10;
    if (writtenChapters.length) {
      const snapRatio = snapshotCount / writtenChapters.length;
      if (snapRatio < 0.8) healthScore -= Math.round((0.8 - snapRatio) * 15);
    }
    healthScore = Math.max(0, Math.min(100, healthScore));

    res.json({
      ok: true,
      summary: {
        healthScore,
        totalChapters: chapters.length,
        writtenChapters: writtenChapters.length,
        totalWrittenWords,
        avgWords,
        lintCleanChapters: lintCleanCount,
        totalLintHigh,
        totalLintMed,
        snapshotCount,
        snapshotPct: writtenChapters.length ? Math.round((snapshotCount / writtenChapters.length) * 100) : 0,
        outlineCount,
        outlinePct: chapters.length ? Math.round((outlineCount / chapters.length) * 100) : 0,
        summaryCount,
        summaryPct: chapters.length ? Math.round((summaryCount / chapters.length) * 100) : 0,
        openForeshadowCount: foreshadowAlerts.length,
        overdueForeshadowCount: overdueFs,
        dueForeshadowCount: foreshadowAlerts.filter((f) => f.level === 'due').length,
        miaCharacterCount: characterAlerts.filter((c) => c.mia).length,
        crossRepeatCount: bookLint.summary.crossRepeatCount,
        longSentenceCount: bookLint.summary.longSentenceCount,
        totalLintMedContent,
        totalLintMedStyle,
      },
      chapters: chapterReports,
      foreshadowAlerts,
      characterAlerts: characterAlerts.sort((a, b) => b.appearances - a.appearances),
      arithmeticWarnings,
      bookLint,
    });
  })
);

export default router;
