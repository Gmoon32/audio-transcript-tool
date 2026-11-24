import React, { useState, useRef, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { Sparkles, BookOpen, ChevronRight } from 'lucide-react';
import type { IdiomMatch } from '../types';
import { getIdiomMeanings } from '../types';

export interface IdiomBadgeProps {
  idiom: IdiomMatch;
  onClick?: (idiom: IdiomMatch) => void;
  size?: 'sm' | 'md';
}

export const IdiomBadge: React.FC<IdiomBadgeProps> = ({
  idiom,
  onClick,
  size = 'md',
}) => {
  const [showTooltip, setShowTooltip] = useState(false);
  const badgeRef = useRef<HTMLButtonElement | null>(null);
  const [coords, setCoords] = useState<{
    top: number;
    left: number;
    width: number;
    arrowLeft: number;
    placeBelow: boolean;
  } | null>(null);

  const { ieltsMeaning, vietnameseMeaning } = getIdiomMeanings(idiom);

  const updateCoords = useCallback(() => {
    if (!badgeRef.current) return;
    const rect = badgeRef.current.getBoundingClientRect();
    const tooltipWidth = Math.min(288, window.innerWidth - 24);
    // Clamp left between 12 and window.innerWidth - tooltipWidth - 12
    const left = Math.max(12, Math.min(window.innerWidth - tooltipWidth - 12, rect.left));
    // Determine whether to place above or below based on available space above
    const placeBelow = rect.top < 220;
    const top = placeBelow ? rect.bottom + 8 : rect.top - 8;
    // Arrow centered on the badge button, clamped within tooltip margins
    const badgeCenter = rect.left + rect.width / 2;
    const arrowLeft = Math.max(16, Math.min(tooltipWidth - 16, badgeCenter - left));

    setCoords({
      top,
      left,
      width: tooltipWidth,
      arrowLeft,
      placeBelow,
    });
  }, []);

  useEffect(() => {
    if (!showTooltip) return;
    updateCoords();

    const handleScrollOrResize = () => {
      updateCoords();
    };

    window.addEventListener('scroll', handleScrollOrResize, true);
    window.addEventListener('resize', handleScrollOrResize);
    return () => {
      window.removeEventListener('scroll', handleScrollOrResize, true);
      window.removeEventListener('resize', handleScrollOrResize);
    };
  }, [showTooltip, updateCoords]);

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (onClick) {
      onClick(idiom);
    } else {
      setShowTooltip((prev) => !prev);
    }
  };

  return (
    <span className="relative inline-flex items-center align-baseline">
      <button
        ref={badgeRef}
        type="button"
        onClick={handleClick}
        onMouseEnter={() => setShowTooltip(true)}
        onMouseLeave={() => setShowTooltip(false)}
        className={`inline-flex items-center gap-1 rounded-md font-medium transition-colors border ${
          size === 'sm'
            ? 'px-1.5 py-0.2 text-[10px]'
            : 'px-2 py-0.5 text-xs'
        } bg-[#FEF2EE] text-[#E05A3A] border-[#F7CFC3] hover:bg-[#FDE7DF] hover:border-[#E05A3A]`}
        title={`IELTS Idiom: ${idiom.phrase}`}
        aria-label={`IELTS Idiom: ${idiom.phrase}`}
      >
        <Sparkles className={size === 'sm' ? 'h-2.5 w-2.5 text-[#E05A3A]' : 'h-3 w-3 text-[#E05A3A]'} strokeWidth={1.75} />
        <span>{idiom.phrase}</span>
      </button>

      {/* Floating Definition Tooltip Card rendered in Portal to prevent scroll container clipping */}
      {showTooltip && coords && typeof document !== 'undefined' && createPortal(
        <div
          role="tooltip"
          style={{
            position: 'fixed',
            left: `${coords.left}px`,
            top: coords.placeBelow ? `${coords.top}px` : undefined,
            bottom: !coords.placeBelow ? `${window.innerHeight - coords.top}px` : undefined,
            width: `${coords.width}px`,
          }}
          className="z-50 rounded-lg border border-[#E4E0D8] bg-[#FFFFFF] p-3.5 shadow-xl text-left pointer-events-auto animate-in fade-in zoom-in-95 duration-100"
          onMouseEnter={() => setShowTooltip(true)}
          onMouseLeave={() => setShowTooltip(false)}
        >
          <div className="flex items-center justify-between border-b border-[#E4E0D8] pb-1.5 mb-2">
            <div className="flex items-center gap-1.5 text-[#E05A3A] font-semibold text-xs">
              <BookOpen className="h-3.5 w-3.5" strokeWidth={1.75} />
              <span>IELTS Lexicon</span>
            </div>
            <span className="rounded bg-[#FEF2EE] px-1.5 py-0.2 text-[9px] font-semibold text-[#E05A3A]">
              Band 7+
            </span>
          </div>

          <div className="space-y-2 text-xs">
            <div>
              <span className="text-[10px] font-semibold tracking-wider uppercase text-[#8A847A] block">
                Expression
              </span>
              <p className="font-semibold text-[#1D1C1A] italic">"{idiom.phrase}"</p>
            </div>

            {ieltsMeaning && (
              <div>
                <span className="text-[10px] font-semibold tracking-wider uppercase text-[#8A847A] block">
                  Meaning in Context
                </span>
                <p className="text-[#5C5852] leading-snug text-[11px]">{ieltsMeaning}</p>
              </div>
            )}

            {vietnameseMeaning && (
              <div className="rounded-md bg-[#FEF2EE] p-2 border border-[#F7CFC3]">
                <span className="text-[10px] font-semibold tracking-wider uppercase text-[#E05A3A] block flex items-center gap-1 mb-0.5">
                  <ChevronRight className="h-3 w-3" strokeWidth={1.75} /> Nghĩa tiếng Việt
                </span>
                <p className="text-[#1D1C1A] font-medium leading-snug text-[11px]">{vietnameseMeaning}</p>
              </div>
            )}
          </div>

          {/* Caret Arrow dynamically positioned and flipped */}
          <div
            style={{ left: `${coords.arrowLeft}px` }}
            className={`absolute h-2 w-2 -translate-x-1/2 rotate-45 border-[#E4E0D8] bg-[#FFFFFF] ${
              coords.placeBelow
                ? 'bottom-full -mb-1 border-l border-t'
                : 'top-full -mt-1 border-r border-b'
            }`}
          />
        </div>,
        document.body
      )}
    </span>
  );
};
