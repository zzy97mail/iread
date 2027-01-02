import { useEffect, useState } from 'react';
import { dayKey, formatDuration } from './lib/util';
import type { Book, ReadingGoalSettings, ReadingSession } from './types';
import './goals.css';

function shiftDate(key: string, days: number) {
  const date = new Date(`${key}T12:00:00`);
  return dayKey(date.setDate(date.getDate() + days));
}

type GoalRow = {
  key: string;
  label: string;
  current: string;
  target: string;
  percent: number;
  remaining: string;
};

function goalsOf(goals?: Partial<ReadingGoalSettings>): ReadingGoalSettings {
  return {
    dailyMinutes: Math.max(0, Number(goals?.dailyMinutes) || 0),
    weeklyDays: Math.min(7, Math.max(0, Number(goals?.weeklyDays) || 0)),
    yearlyBooks: Math.max(0, Number(goals?.yearlyBooks) || 0),
  };
}

export function ReadingGoals({ goals, sessions, books, onSetup }: {
  goals?: Partial<ReadingGoalSettings>;
  sessions: ReadingSession[];
  books: Book[];
  onSetup?: () => void;
}) {
  const [today, setToday] = useState(() => dayKey());
  useEffect(() => {
    const next = new Date();
    const timer = window.setTimeout(() => setToday(dayKey()), next.setHours(24, 0, 0, 0) - Date.now() + 100);
    return () => window.clearTimeout(timer);
  }, [today]);

  const normalized = goalsOf(goals);
  const byDay = new Map<string, number>();
  const now = Date.now();
  for (const session of sessions) {
    if (session.deleted || !Number.isFinite(session.activeSeconds) || session.activeSeconds <= 0 || session.activeSeconds > 86400 ||
      !Number.isFinite(session.startedAt) || session.startedAt > now || !/^\d{4}-\d{2}-\d{2}$/.test(session.dayKey)) continue;
    byDay.set(session.dayKey, (byDay.get(session.dayKey) ?? 0) + session.activeSeconds);
  }
  const dailySeconds = byDay.get(today) ?? 0;
  const monday = shiftDate(today, -(new Date(`${today}T12:00:00`).getDay() + 6) % 7);
  let weeklyDays = 0;
  for (let index = 0; index < 7; index++) {
    if ((byDay.get(shiftDate(monday, index)) ?? 0) >= 60) weeklyDays++;
  }
  const year = today.slice(0, 4);
  const yearlyBooks = books.filter(book => {
    if (book.deleted || book.status !== 'finished') return false;
    const finishedAt = book.finishedAt ?? book.lastOpenedAt ?? book.updatedAt;
    return Number.isFinite(finishedAt) && new Date(finishedAt).getFullYear() === Number(year);
  }).length;

  const rows: GoalRow[] = [];
  if (normalized.dailyMinutes > 0) {
    const percent = Math.min(100, dailySeconds / (normalized.dailyMinutes * 60) * 100);
    rows.push({
      key: 'daily', label: '今日阅读', current: `${Math.floor(dailySeconds / 60)} 分钟`, target: `${normalized.dailyMinutes} 分钟`,
      percent, remaining: percent >= 100 ? '已完成' : `还差 ${formatDuration(Math.max(0, normalized.dailyMinutes * 60 - dailySeconds))}`,
    });
  }
  if (normalized.weeklyDays > 0) {
    const percent = Math.min(100, weeklyDays / normalized.weeklyDays * 100);
    rows.push({
      key: 'weekly', label: '本周阅读', current: `${weeklyDays} 天`, target: `${normalized.weeklyDays} 天`,
      percent, remaining: percent >= 100 ? '已完成' : `还差 ${normalized.weeklyDays - weeklyDays} 天`,
    });
  }
  if (normalized.yearlyBooks > 0) {
    const percent = Math.min(100, yearlyBooks / normalized.yearlyBooks * 100);
    rows.push({
      key: 'yearly', label: '今年读完', current: `${yearlyBooks} 本`, target: `${normalized.yearlyBooks} 本`,
      percent, remaining: percent >= 100 ? '已完成' : `还差 ${normalized.yearlyBooks - yearlyBooks} 本`,
    });
  }

  if (!rows.length) return <div className="reading-goals is-empty" aria-label="阅读目标">
    <div><strong>还没有阅读目标</strong><small>设一个每日、每周或年度目标，让阅读有一个温柔的方向。</small></div>
    {onSetup && <button type="button" className="reading-goals-setup" onClick={onSetup}>设置目标</button>}
  </div>;

  return <div className="reading-goals" aria-label="阅读目标">
    <div className="reading-goals-head"><div><h3>阅读目标</h3><small>{today} · 当前周期</small></div>
      {onSetup && <button type="button" className="reading-goals-setup" onClick={onSetup}>调整</button>}
    </div>
    <div className="reading-goals-list">
      {rows.map(row => <div key={row.key} className="reading-goal-row">
        <div className="reading-goal-meta">
          <span>{row.label}</span>
          <strong>{row.current}<small> / {row.target}</small></strong>
        </div>
        <div className="reading-goal-track" role="progressbar" aria-label={`${row.label}目标进度`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(row.percent)}>
          <span style={{ width: `${Math.max(row.percent, row.percent > 0 ? 2 : 0)}%` }} />
        </div>
        <small className={row.percent >= 100 ? 'is-done' : ''}>{row.remaining}</small>
      </div>)}
    </div>
  </div>;
}
