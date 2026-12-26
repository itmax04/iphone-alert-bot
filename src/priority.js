// Состояние влияет только на порядок, а не на расчёт прибыли и не на зелёный сигнал.
const body = /рамк|корпус|гран[ияе]|боков|торц|ободк|rahmen|gehäuse|kante|seite|rand/i;
const marks = /царап|пот[её]рт|kratzer|gebrauchsspur/i;
const serious = /скол|вмят|изгиб|погнут|трещ|глубок|разбит|сильн|деформ|delle|riss|bruch|tiefe|starke|verbogen/i;
const screen = /диспле|экран|камер|стекл|display|bildschirm|glas|kamera/i;
const lightMarks = (text) => marks.test(text) && body.test(text) && !serious.test(text) && !screen.test(text);
const cosmeticInText = (text) => {
  const phrases = text.split(/[.,;!\n]/).filter((s) => marks.test(s));
  return phrases.length > 0 && phrases.every(lightMarks);
};

export function conditionRank(state, item, discounted, vision = null, textFaults = state.faults) {
  const { health, blocked, faults } = state;
  if (blocked || (health != null && (health < 85 || health > 100))) return 5;
  if (faults.some((f) => f !== 'scratches' && f !== 'frame')) return 5;
  const text = (item.title + '\n' + item.description).replace(
    /(?:kein\w*|ohne)\s+(?:(?:sichtbare|leichte|starke)\w*\s+)?(?:gebrauchsspur|kratzer)\w*/gi,
    '',
  );
  const wear = /gebrauchsspur/i.test(text);
  if (faults.length || wear) {
    if (!discounted || textFaults.includes('frame')) return 5;
    if ((textFaults.includes('scratches') || wear) && !cosmeticInText(text)) return 5;
    const photoIssues = vision?.photos.flatMap((p) => p.issues) || [];
    if (photoIssues.some((i) => !lightMarks(i.note))) return 5;
    if (!wear && !textFaults.length && !photoIssues.length) return 5;
    return health == null ? 4 : 3;
  }
  return health == null ? 4 : health >= 90 ? 1 : 2;
}

export function reportRank(report) {
  const { item, state, vision, reasons, textFaults, forecast, decision } = report;
  if (
    report.sellerWeight < 0 ||
    state.blocked ||
    report.repeat ||
    vision.conflict ||
    report.ad?.reserved ||
    reasons.some(
      (r) =>
        !/^(нет пяти сопоставимых предложений|мало аналогов с такой батареей|большой разброс цен|не видно чётко:|не определена точная версия или память)/.test(
          r,
        ),
    )
  )
    return 5;
  if (
    vision.error ||
    !vision.total ||
    vision.photos.length !== vision.total ||
    vision.photos.some((p) => p.issues.some((i) => !i.certain))
  )
    return 5;
  const discount =
    (forecast?.offer > 0 && forecast.offer < item.price) ||
    (decision.offer > 0 && decision.offer < item.price) ||
    item.oldPrice > item.price;
  return conditionRank(state, item, discount, vision, textFaults);
}

export function priorityLabel(rank, health) {
  if (rank === 3) return '⭐ ' + health + '% · со скидкой · ';
  if (rank <= 2) return '⭐ ' + health + '% · ';
  return '';
}

// В каждом блоке четыре места приоритетным, одно остальным. Не оставляем пустых мест.
export function mixByCondition(rows) {
  const ordered = [...rows].sort((a, b) => a.rank - b.rank || (b.sellerWeight ?? 0) - (a.sellerWeight ?? 0) || b.sent_at - a.sent_at);
  const preferred = ordered.filter((r) => r.rank <= 3);
  const other = ordered.filter((r) => r.rank > 3);
  let a = 0,
    b = 0;
  return ordered.map((_, i) => ((i % 5 !== 4 && a < preferred.length) || b === other.length ? preferred[a++] : other[b++]));
}
