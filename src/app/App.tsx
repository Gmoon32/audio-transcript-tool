import { useState } from 'react';
import './App.css';
import { QuestionPanel } from '../features/questions';

export function App() {
  const [activeTab, setActiveTab] = useState<'script' | 'timeline'>('script');
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [currentTimeMs, setCurrentTimeMs] = useState<number>(1420);
  const totalDurationMs = 124500; // 02:04

  const formatTime = (ms: number) => {
    const totalSecs = Math.floor(ms / 1000);
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    return `${mins < 10 ? '0' : ''}${mins}:${secs < 10 ? '0' : ''}${secs}`;
  };

  return (
    <div className="flex h-screen w-screen flex-col bg-zinc-100 text-zinc-900 font-sans select-none overflow-hidden">
      {/* Top Application Header */}
      <header className="flex h-12 items-center justify-between border-b border-zinc-200 bg-white px-4 shadow-xs z-10">
        <div className="flex items-center gap-3">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-zinc-900 text-white font-bold text-xs shadow-xs">
            IS
          </div>
          <div className="flex items-baseline gap-2">
            <h1 className="text-sm font-bold tracking-tight text-zinc-900">
              IELTS Speaking Studio
            </h1>
            <span className="text-[11px] font-medium text-zinc-400">
              v0.1.0 • Offline Engine
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 border border-emerald-200">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
            <span>Whisper base.en</span>
          </div>
          <div className="flex items-center gap-1.5 rounded-full bg-zinc-100 px-2.5 py-0.5 text-[11px] font-semibold text-zinc-600 border border-zinc-200">
            <span>SQLite WAL</span>
          </div>
        </div>
      </header>

      {/* Main Studio Two-Column Layout */}
      <main className="flex flex-1 overflow-hidden">
        {/* Left Panel: Audio Player & Real-time Transcript (55%) */}
        <section className="flex flex-1 flex-col border-r border-zinc-200 bg-white overflow-hidden min-w-[400px]">
          {/* Audio Controls Bar */}
          <div className="flex flex-col gap-2 border-b border-zinc-200 bg-zinc-50 p-4">
            <div className="flex items-center justify-between text-xs">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setIsPlaying(!isPlaying)}
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-zinc-900 text-white shadow-xs hover:bg-zinc-800 transition-colors"
                >
                  {isPlaying ? '⏸' : '▶'}
                </button>
                <div className="flex flex-col">
                  <span className="font-semibold text-zinc-800">
                    Candidate_Part2_Recording.wav
                  </span>
                  <span className="font-mono text-[10px] text-zinc-500">
                    16 kHz Mono • Speech-to-Text Aligned
                  </span>
                </div>
              </div>

              <div className="font-mono text-xs font-semibold text-zinc-600">
                {formatTime(currentTimeMs)} / {formatTime(totalDurationMs)}
              </div>
            </div>

            {/* Scrub Progress Bar */}
            <input
              type="range"
              min={0}
              max={totalDurationMs}
              value={currentTimeMs}
              onChange={(e) => setCurrentTimeMs(Number(e.target.value))}
              className="h-1.5 w-full cursor-pointer appearance-none rounded-lg bg-zinc-200 accent-zinc-900"
            />
          </div>

          {/* Transcript View Tabs */}
          <div className="flex items-center justify-between border-b border-zinc-200 bg-white px-4 py-2">
            <div className="flex rounded-md border border-zinc-200 bg-zinc-100 p-0.5 text-xs shadow-xs">
              <button
                type="button"
                onClick={() => setActiveTab('script')}
                className={`rounded px-3 py-1 font-medium transition-colors ${
                  activeTab === 'script'
                    ? 'bg-white text-zinc-900 shadow-xs'
                    : 'text-zinc-600 hover:text-zinc-900'
                }`}
              >
                Full Script (Mode 1)
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('timeline')}
                className={`rounded px-3 py-1 font-medium transition-colors ${
                  activeTab === 'timeline'
                    ? 'bg-white text-zinc-900 shadow-xs'
                    : 'text-zinc-600 hover:text-zinc-900'
                }`}
              >
                Timeline (Mode 2)
              </button>
            </div>

            <button
              type="button"
              className="rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 shadow-xs"
            >
              Export Transcript ▾
            </button>
          </div>

          {/* Transcript Content Display */}
          <div className="flex-1 overflow-auto p-6 leading-relaxed">
            {activeTab === 'script' ? (
              <div className="space-y-4 text-sm text-zinc-800">
                <p>
                  <span
                    onClick={() => setCurrentTimeMs(0)}
                    className="cursor-pointer rounded bg-amber-100 px-1 py-0.5 text-amber-900 font-medium transition-colors hover:bg-amber-200"
                  >
                    I would like to talk about a memorable work of art that made a profound
                    impression on me.
                  </span>{' '}
                  <span
                    onClick={() => setCurrentTimeMs(3400)}
                    className="cursor-pointer hover:bg-zinc-100 rounded px-0.5 transition-colors"
                  >
                    It was Vincent van Gogh's famous masterpiece, The Starry Night, which I had
                    the privilege of admiring in person at the Museum of Modern Art in New York.
                  </span>
                </p>
                <p>
                  <span
                    onClick={() => setCurrentTimeMs(9200)}
                    className="cursor-pointer hover:bg-zinc-100 rounded px-0.5 transition-colors"
                  >
                    What struck me most was the swirling, tempestuous night sky filled with vivid
                    yellow stars and deep cobalt hues. The thick, expressive brushstrokes gave the
                    canvas a sense of motion and vitality that prints could never replicate.
                  </span>
                </p>
              </div>
            ) : (
              <div className="space-y-3 font-mono text-xs">
                <div className="flex items-start gap-3 rounded-lg border border-zinc-100 bg-zinc-50/60 p-3">
                  <span className="rounded bg-zinc-200 px-1.5 py-0.5 text-[11px] font-bold text-zinc-700">
                    [00:00 - 00:03]
                  </span>
                  <div className="flex-1 text-zinc-800">
                    <span className="font-semibold text-amber-700">I</span>{' '}
                    <span>would</span> <span>like</span> <span>to</span> <span>talk</span>{' '}
                    <span>about</span> <span>a</span> <span>memorable</span> <span>work</span>{' '}
                    <span>of</span> <span>art</span>.
                  </div>
                </div>

                <div className="flex items-center gap-2 px-3 py-1 text-[11px] font-medium text-zinc-400 italic">
                  <span className="h-px flex-1 bg-zinc-200" />
                  <span>Acoustic Pause (0.75s silence break)</span>
                  <span className="h-px flex-1 bg-zinc-200" />
                </div>

                <div className="flex items-start gap-3 rounded-lg border border-zinc-100 bg-zinc-50/60 p-3">
                  <span className="rounded bg-zinc-200 px-1.5 py-0.5 text-[11px] font-bold text-zinc-700">
                    [00:04 - 00:09]
                  </span>
                  <div className="flex-1 text-zinc-800">
                    <span>It</span> <span>was</span> <span>Vincent</span> <span>van</span>{' '}
                    <span>Gogh's</span> <span>famous</span> <span>masterpiece</span>...
                  </div>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* Right Panel: IELTS Question Documents (PDF, DOCX, TXT, Annotations, Cue Card) (45%) */}
        <section className="flex flex-1 flex-col min-w-[420px] max-w-[55%]">
          <QuestionPanel sessionId="active-session-1" />
        </section>
      </main>
    </div>
  );
}

export default App;
