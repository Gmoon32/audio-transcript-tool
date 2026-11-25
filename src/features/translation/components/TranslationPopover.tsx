import React, { useState, useEffect, useRef } from 'react';
import {
  Languages,
  Copy,
  Check,
  X,
  Sparkles,
  Zap,
  RotateCw,
  Cpu,
  Loader2,
  AlertCircle,
} from 'lucide-react';
import type { TranslationResponse, IdiomMatch } from '../types';
import { translateText } from '../api';
import { getIdiomMeanings } from '../types';

export interface TranslationPopoverProps {
  text: string;
  isOpen: boolean;
  onClose: () => void;
  cachedResponse?: TranslationResponse | null;
  onSelectIdiom?: (idiom: IdiomMatch) => void;
}

export const TranslationPopover: React.FC<TranslationPopoverProps> = ({
  text,
  isOpen,
  onClose,
  cachedResponse,
  onSelectIdiom,
}) => {
  const [loading, setLoading] = useState<boolean>(false);
  const [data, setData] = useState<TranslationResponse | null>(cachedResponse || null);
  const [copied, setCopied] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef<number>(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Invalidate any in-flight requests (including retries) and clear timers on unmount
  useEffect(() => {
    return () => {
      requestIdRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Close on Escape key
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  // Fetch translation
  useEffect(() => {
    if (!isOpen || !text) {
      requestIdRef.current += 1;
      setLoading(false);
      return;
    }

    const reqId = ++requestIdRef.current;

    if (cachedResponse && cachedResponse.originalText === text) {
      setData(cachedResponse);
      setError(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);

    translateText(text)
      .then((res) => {
        if (requestIdRef.current === reqId) {
          setData(res);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (requestIdRef.current === reqId) {
          const errMsg = typeof err === 'string' ? err : err?.message || 'Translation unavailable';
          setError(errMsg);
          setLoading(false);
        }
      });

    return () => {
      if (requestIdRef.current === reqId) {
        requestIdRef.current += 1;
      }
    };
  }, [isOpen, text, cachedResponse]);

  if (!isOpen || !text) return null;

  const handleCopy = async () => {
    if (!data?.translatedText) return;
    try {
      await navigator.clipboard.writeText(data.translatedText);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 2000);
    } catch (err) {
      console.error('Failed to copy translation', err);
    }
  };

  const handleRetry = () => {
    if (!isOpen || !text) return;
    const reqId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    translateText(text, { useCache: false })
      .then((res) => {
        if (requestIdRef.current === reqId) {
          setData(res);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (requestIdRef.current === reqId) {
          const errMsg = typeof err === 'string' ? err : err?.message || 'Translation unavailable';
          setError(errMsg);
          setLoading(false);
        }
      });
  };

  const isDesktopRequiredError =
    error &&
    (error.includes('BackendUnavailableError') ||
      error.includes('desktop') ||
      error.includes('Tauri'));

  return (
    <div
      role="dialog"
      aria-modal="false"
      aria-label="Contextual Translation"
      className="fixed bottom-5 right-5 z-50 w-[380px] max-w-[calc(100vw-2rem)] rounded-xl border border-[#E4E0D8] bg-[#FFFFFF] p-4 shadow-xl select-text animate-in slide-in-from-bottom-2 fade-in duration-150"
    >
      {/* Popover Header */}
      <div className="flex items-center justify-between border-b border-[#E4E0D8] pb-2.5 mb-3">
        <div className="flex items-center gap-2">
          <div className="flex h-6 w-6 items-center justify-center rounded-lg bg-[#FEF2EE] text-[#E05A3A]">
            <Languages className="h-3.5 w-3.5" strokeWidth={1.75} />
          </div>
          <div>
            <h3 className="text-xs font-semibold text-[#1D1C1A]">Translation</h3>
            <p className="text-[10px] text-[#8A847A]">
              Marian OPUS-MT EN-VI
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handleRetry}
            disabled={loading}
            title="Re-translate"
            aria-label="Re-translate"
            className="flex h-6 w-6 items-center justify-center rounded-lg border border-[#D8D3C8] bg-[#FDFCFA] text-[#5C5852] shadow-[0_1.5px_0_0_#D8D3C8] hover:bg-[#F7F4EE] hover:text-[#1D1C1A] active:translate-y-[1px] active:shadow-none transition-all disabled:opacity-40"
          >
            <RotateCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} strokeWidth={1.75} />
          </button>
          <button
            type="button"
            onClick={onClose}
            title="Close (Esc)"
            aria-label="Close translation popover"
            className="flex h-6 w-6 items-center justify-center rounded-lg border border-[#D8D3C8] bg-[#FDFCFA] text-[#5C5852] shadow-[0_1.5px_0_0_#D8D3C8] hover:bg-[#F7F4EE] hover:text-[#1D1C1A] active:translate-y-[1px] active:shadow-none transition-all"
          >
            <X className="h-3 w-3" strokeWidth={1.75} />
          </button>
        </div>
      </div>

      {/* Body */}
      {loading ? (
        <div className="flex flex-col items-center justify-center py-6 space-y-2">
          <Loader2 className="h-5 w-5 animate-spin text-[#E05A3A]" strokeWidth={1.75} />
          <span className="text-[11px] text-[#8A847A]">
            Translating with OPUS-MT...
          </span>
        </div>
      ) : error ? (
        <div className="rounded-lg bg-[#FAF8F5] p-3 text-xs border border-[#E4E0D8] space-y-1.5">
          <div className="flex items-center gap-1.5 text-[#B45309] font-medium">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
            <span>Translation Unavailable</span>
          </div>
          <p className="text-[#5C5852] leading-relaxed text-[11px]">
            {isDesktopRequiredError
              ? 'Offline neural translation requires the Tauri desktop environment with Marian OPUS-MT models.'
              : error}
          </p>
        </div>
      ) : data ? (
        <div className="space-y-3">
          {/* Original Source English */}
          <div className="rounded-lg bg-[#FAF8F5] p-2.5 border border-[#E4E0D8]">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-[#8A847A] block mb-1">
              English Source
            </span>
            <p className="text-xs text-[#1D1C1A] leading-relaxed line-clamp-3">
              "{data.originalText}"
            </p>
          </div>

          {/* Vietnamese Translation */}
          <div className="rounded-lg bg-[#FEF2EE] p-3 border border-[#F7CFC3]">
            <div className="flex items-center justify-between mb-1">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-[#E05A3A]">
                Tiếng Việt
              </span>
              <button
                type="button"
                onClick={handleCopy}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[#E05A3A] hover:text-[#D14F30] transition-colors"
              >
                {copied ? (
                  <>
                    <Check className="h-3 w-3 text-[#1F7A5A]" strokeWidth={1.75} />
                    <span className="text-[#1F7A5A]">Đã chép</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" strokeWidth={1.75} />
                    <span>Sao chép</span>
                  </>
                )}
              </button>
            </div>
            <p className="text-xs font-medium text-[#1D1C1A] leading-relaxed">
              {data.translatedText}
            </p>
          </div>

          {/* Detected IELTS Idioms */}
          {data.idiomsDetected && data.idiomsDetected.length > 0 && (
            <div className="space-y-1.5 border-t border-[#E4E0D8] pt-2">
              <div className="flex items-center gap-1 text-xs font-semibold text-[#E05A3A]">
                <Sparkles className="h-3 w-3 text-[#E05A3A]" strokeWidth={1.75} />
                <span>IELTS Lexicon ({data.idiomsDetected.length})</span>
              </div>

              <div className="space-y-1.5 max-h-32 overflow-y-auto pr-1">
                {data.idiomsDetected.map((idiom, idx) => {
                  const { ieltsMeaning, vietnameseMeaning } = getIdiomMeanings(idiom);
                  return (
                    <div
                      key={idx}
                      onClick={() => onSelectIdiom && onSelectIdiom(idiom)}
                      className="rounded border border-[#E4E0D8] bg-[#FFFFFF] p-2 text-xs space-y-0.5 hover:border-[#E05A3A] hover:bg-[#FEF2EE]/40 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-[#1D1C1A] italic text-[11px]">
                          "{idiom.phrase}"
                        </span>
                        <span className="rounded bg-[#FEF2EE] px-1.5 py-0.2 text-[9px] font-semibold text-[#E05A3A]">
                          Band 7+
                        </span>
                      </div>
                      {ieltsMeaning && (
                        <p className="text-[#5C5852] text-[10px] leading-snug">
                          {ieltsMeaning}
                        </p>
                      )}
                      {vietnameseMeaning && (
                        <p className="text-[#E05A3A] text-[10px] font-medium leading-snug">
                          → {vietnameseMeaning}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Footer Metrics */}
          <div className="flex items-center justify-between border-t border-[#E4E0D8] pt-2 text-[10px] text-[#8A847A]">
            <div className="flex items-center gap-2">
              <span className="flex items-center gap-1 font-mono">
                <Cpu className="h-3 w-3 text-[#8A847A]" strokeWidth={1.75} />
                {data.modelName}
              </span>
              <span>•</span>
              <span className="flex items-center gap-0.5">
                <Zap className="h-3 w-3 text-[#E05A3A]" strokeWidth={1.75} />
                {data.latencyMs} ms
              </span>
            </div>

            <div className="flex items-center gap-1">
              <span
                className={`inline-block h-1.5 w-1.5 rounded-full ${
                  data.cached ? 'bg-[#1F7A5A]' : 'bg-[#E05A3A]'
                }`}
              />
              <span className="font-medium text-[#5C5852]">
                {data.cached ? 'Cached' : 'Live Inference'}
              </span>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
};
