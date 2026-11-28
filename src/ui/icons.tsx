import type { ComponentPropsWithoutRef } from 'react';
import spriteUrl from './lucide.svg';

type IconProps = ComponentPropsWithoutRef<'svg'> & { size?: number | string };

function createIcon(name: string) {
  return function Icon({ size = 24, ...props }: IconProps) {
    const hasLabel = props['aria-label'] || props['aria-labelledby'];

    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden={hasLabel ? undefined : true}
        focusable="false"
        {...props}
      >
        <use href={`${spriteUrl}#${name}`} />
      </svg>
    );
  };
}

export const AlertCircle = createIcon('circle-exclamation-point');
export const AlertTriangle = createIcon('triangle-exclamation-point');
export const ArrowLeftRight = createIcon('arrow-left-right');
export const ArrowUpCircle = createIcon('circle-arrow-up');
export const AudioLines = createIcon('audio-lines');
export const Ban = createIcon('ban');
export const BookOpen = createIcon('book-open');
export const Brain = createIcon('brain');
export const CassetteTape = createIcon('cassette-tape');
export const Check = createIcon('check');
export const CheckCircle2 = createIcon('circle-check');
export const ChevronDown = createIcon('chevron-down');
export const ChevronLeft = createIcon('chevron-left');
export const ChevronRight = createIcon('chevron-right');
export const ChevronUp = createIcon('chevron-up');
export const Clock = createIcon('clock');
export const Compass = createIcon('compass');
export const Copy = createIcon('copy');
export const Cpu = createIcon('cpu');
export const Database = createIcon('database');
export const Download = createIcon('download');
export const ExternalLink = createIcon('external-link');
export const FileAudio = createIcon('file-headphone');
export const FileText = createIcon('file-text');
export const FolderOpen = createIcon('folder-open');
export const GripVertical = createIcon('grip-vertical');
export const Info = createIcon('info');
export const Languages = createIcon('languages');
export const List = createIcon('list');
export const Loader2 = createIcon('loader-circle');
export const Pause = createIcon('pause');
export const Pencil = createIcon('pencil');
export const Play = createIcon('play');
export const Plus = createIcon('plus');
export const Power = createIcon('power');
export const RefreshCw = createIcon('refresh-cw');
export const RotateCcw = createIcon('rotate-ccw');
export const RotateCw = createIcon('rotate-cw');
export const Search = createIcon('search');
export const ShieldCheck = createIcon('shield-check');
export const Sparkles = createIcon('sparkles');
export const TextAlignStart = createIcon('text-align-start');
export const Timer = createIcon('timer');
export const Trash2 = createIcon('trash');
export const Upload = createIcon('upload');
export const Volume1 = createIcon('volume-1');
export const Volume2 = createIcon('volume-2');
export const VolumeX = createIcon('volume-x');
export const X = createIcon('x');
export const Zap = createIcon('zap');
export const ZoomIn = createIcon('zoom-in');
export const ZoomOut = createIcon('zoom-out');
