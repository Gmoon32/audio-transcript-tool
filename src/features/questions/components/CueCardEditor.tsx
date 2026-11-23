import React, { useState, useEffect } from 'react';
import type { CueCardPrompt, IeltsPartType } from '../types';
import { SAMPLE_CUE_CARD } from '../api';

interface CueCardEditorProps {
  initialPrompt?: CueCardPrompt;
  onSavePrompt?: (prompt: CueCardPrompt) => void;
}

export const CueCardEditor: React.FC<CueCardEditorProps> = ({
  initialPrompt = SAMPLE_CUE_CARD,
  onSavePrompt,
}) => {
  const [prompt, setPrompt] = useState<CueCardPrompt>(initialPrompt);
  const [newBullet, setNewBullet] = useState<string>('');
  const [isSaved, setIsSaved] = useState<boolean>(false);

  // 1-minute preparation timer state
  const [timerSeconds, setTimerSeconds] = useState<number>(60);
  const [isTimerRunning, setIsTimerRunning] = useState<boolean>(false);

  useEffect(() => {
    let interval: ReturnType<typeof setInterval> | null = null;
    if (isTimerRunning && timerSeconds > 0) {
      interval = setInterval(() => {
        setTimerSeconds((prev) => prev - 1);
      }, 1000);
    } else if (timerSeconds === 0) {
      setIsTimerRunning(false);
    }
    return () => {
      if (interval) clearInterval(interval);
    };
  }, [isTimerRunning, timerSeconds]);

  const handleTimerReset = () => {
    setIsTimerRunning(false);
    setTimerSeconds(60);
  };

  const handleAddBullet = () => {
    if (newBullet.trim()) {
      setPrompt({
        ...prompt,
        bulletPoints: [...prompt.bulletPoints, newBullet.trim()],
      });
      setNewBullet('');
      setIsSaved(false);
    }
  };

  const handleRemoveBullet = (index: number) => {
    setPrompt({
      ...prompt,
      bulletPoints: prompt.bulletPoints.filter((_, i) => i !== index),
    });
    setIsSaved(false);
  };

  const handleSave = () => {
    onSavePrompt?.(prompt);
    setIsSaved(true);
    setTimeout(() => setIsSaved(false), 2500);
  };

  return (
    <div className="flex flex-col h-full bg-zinc-50 overflow-auto p-6">
      <div className="w-full max-w-3xl mx-auto space-y-6">
        {/* Header with 1-Minute Prep Timer */}
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-amber-200 bg-amber-50/70 p-4 shadow-xs">
          <div>
            <h2 className="text-sm font-bold text-amber-900">
              IELTS Speaking Cue Card Studio
            </h2>
            <p className="text-xs text-amber-700">
              Structured preparation & prompt management for candidate practice
            </p>
          </div>

          {/* 1-Minute Preparation Timer */}
          <div className="flex items-center gap-3 bg-white px-3 py-1.5 rounded-lg border border-amber-200 shadow-xs">
            <div className="flex flex-col items-center">
              <span className="text-[10px] font-semibold text-zinc-500 uppercase tracking-wider">
                1-Min Prep Timer
              </span>
              <span
                className={`font-mono text-base font-extrabold ${
                  timerSeconds <= 10 && timerSeconds > 0
                    ? 'text-red-600 animate-pulse'
                    : timerSeconds === 0
                      ? 'text-red-700 font-black'
                      : 'text-zinc-800'
                }`}
              >
                00:{timerSeconds < 10 ? `0${timerSeconds}` : timerSeconds}
              </span>
            </div>

            <div className="flex items-center gap-1 border-l border-zinc-200 pl-2">
              <button
                type="button"
                onClick={() => setIsTimerRunning(!isTimerRunning)}
                className={`rounded px-2 py-1 text-xs font-semibold text-white shadow-xs transition-colors ${
                  isTimerRunning
                    ? 'bg-amber-600 hover:bg-amber-700'
                    : 'bg-emerald-600 hover:bg-emerald-700'
                }`}
              >
                {isTimerRunning ? 'Pause' : timerSeconds === 60 ? 'Start' : 'Resume'}
              </button>
              <button
                type="button"
                onClick={handleTimerReset}
                className="rounded px-2 py-1 text-xs font-medium text-zinc-600 hover:bg-zinc-100"
              >
                Reset
              </button>
            </div>
          </div>
        </div>

        {/* Card Form */}
        <div className="rounded-xl border border-zinc-200 bg-white p-6 shadow-sm space-y-5">
          {/* Part Type Switcher */}
          <div>
            <label className="block text-xs font-semibold text-zinc-700 uppercase tracking-wider mb-1.5">
              IELTS Test Section
            </label>
            <div className="flex gap-2">
              {(
                [
                  { type: 'Part1', label: 'Part 1: Introduction' },
                  { type: 'Part2', label: 'Part 2: Long Turn (Cue Card)' },
                  { type: 'Part3', label: 'Part 3: Discussion' },
                ] as { type: IeltsPartType; label: string }[]
              ).map((p) => (
                <button
                  key={p.type}
                  type="button"
                  onClick={() => {
                    setPrompt({ ...prompt, partType: p.type });
                    setIsSaved(false);
                  }}
                  className={`rounded-md px-3 py-1.5 text-xs font-semibold border transition-all ${
                    prompt.partType === p.type
                      ? 'bg-zinc-800 text-white border-zinc-900 shadow-xs'
                      : 'bg-zinc-50 text-zinc-600 border-zinc-200 hover:bg-zinc-100'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          {/* Topic Title */}
          <div>
            <label className="block text-xs font-semibold text-zinc-700 uppercase tracking-wider mb-1">
              Topic Title
            </label>
            <input
              type="text"
              value={prompt.topicTitle}
              onChange={(e) => {
                setPrompt({ ...prompt, topicTitle: e.target.value });
                setIsSaved(false);
              }}
              placeholder="e.g. Describe a memorable holiday or journey"
              className="w-full rounded-md border border-zinc-200 px-3 py-2 text-sm text-zinc-800 focus:border-amber-500 focus:outline-none focus:ring-2 focus:ring-amber-500/20"
            />
          </div>

          {/* Prompt Description */}
          <div>
            <label className="block text-xs font-semibold text-zinc-700 uppercase tracking-wider mb-1">
              Main Prompt / Question
            </label>
            <textarea
              rows={2}
              value={prompt.promptText}
              onChange={(e) => {
                setPrompt({ ...prompt, promptText: e.target.value });
                setIsSaved(false);
              }}
              placeholder="You should say: ..."
              className="w-full rounded-md border border-zinc-200 p-3 text-sm text-zinc-800 focus:border-amber-500 focus:outline-none focus:ring-2 focus:ring-amber-500/20"
            />
          </div>

          {/* Bullet Points Checklist */}
          <div>
            <label className="block text-xs font-semibold text-zinc-700 uppercase tracking-wider mb-1">
              Cue Card Bullet Points ("You should say...")
            </label>
            <div className="space-y-2 mb-3">
              {prompt.bulletPoints.map((bp, idx) => (
                <div
                  key={idx}
                  className="flex items-center justify-between gap-2 rounded-md border border-zinc-100 bg-zinc-50 px-3 py-1.5 text-xs text-zinc-800"
                >
                  <span className="flex items-center gap-2">
                    <span className="font-bold text-amber-700">•</span>
                    <span>{bp}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => handleRemoveBullet(idx)}
                    className="text-zinc-400 hover:text-red-600 transition-colors"
                    title="Remove bullet point"
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>

            <div className="flex gap-2">
              <input
                type="text"
                value={newBullet}
                onChange={(e) => setNewBullet(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), handleAddBullet())}
                placeholder="Add prompt bullet point..."
                className="flex-1 rounded-md border border-zinc-200 px-3 py-1.5 text-xs text-zinc-800 focus:border-amber-500 focus:outline-none focus:ring-2 focus:ring-amber-500/20"
              />
              <button
                type="button"
                onClick={handleAddBullet}
                className="rounded-md bg-zinc-100 px-3 py-1.5 text-xs font-semibold text-zinc-700 border border-zinc-300 hover:bg-zinc-200"
              >
                + Add
              </button>
            </div>
          </div>

          {/* Candidate Preparation Notes */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="block text-xs font-semibold text-zinc-700 uppercase tracking-wider">
                Candidate 1-Minute Prep Notes & Vocabulary Bank
              </label>
              <span className="text-[11px] text-zinc-400 italic">
                Simulates scratch paper notes during the test
              </span>
            </div>
            <textarea
              rows={4}
              value={prompt.notesText}
              onChange={(e) => {
                setPrompt({ ...prompt, notesText: e.target.value });
                setIsSaved(false);
              }}
              placeholder="Jot down keywords, collocations, idiomatic expressions, and timeline points..."
              className="w-full rounded-md border border-zinc-200 p-3 font-mono text-xs leading-relaxed text-zinc-800 bg-amber-50/20 focus:border-amber-500 focus:outline-none focus:ring-2 focus:ring-amber-500/20"
            />
          </div>

          {/* Save Action */}
          <div className="flex items-center justify-end gap-3 pt-2 border-t border-zinc-100">
            {isSaved && (
              <span className="text-xs font-medium text-emerald-600 animate-fade-in">
                Cue card saved successfully ✓
              </span>
            )}
            <button
              type="button"
              onClick={handleSave}
              className="rounded-lg bg-zinc-900 px-4 py-2 text-xs font-semibold text-white hover:bg-zinc-800 shadow-sm transition-colors"
            >
              Save Cue Card Prompt
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
