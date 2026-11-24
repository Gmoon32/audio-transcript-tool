/**
 * Strict TypeScript types for IELTS Listening Question Documents and Annotations.
 */

export type DocumentFormat = 'pdf' | 'docx' | 'txt' | 'Pdf' | 'Docx' | 'Txt' | 'unknown' | 'Unknown';

export interface DocumentMetadata {
  id: string;
  sessionId?: string | null;
  originalFilename: string;
  storedFilename: string;
  mimeType: string;
  format: DocumentFormat;
  fileSizeBytes: number;
  fileHash: string;
  pageCount?: number | null;
  createdAt: string;
  updatedAt?: string | null;
}

export type AnnotationType = 'Highlight' | 'Ink' | 'Text' | 'Underline';

export interface AnnotationPoint {
  x: number;
  y: number;
}

export interface AnnotationGeometry {
  points?: AnnotationPoint[];
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export interface DocumentAnnotation {
  id: string;
  documentId: string;
  pageNumber: number;
  annotationType: AnnotationType;
  color: string;
  geometry: AnnotationGeometry;
  contentText?: string;
  author?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface DocumentAnnotationInput {
  id?: string;
  pageNumber: number;
  annotationType: AnnotationType;
  color: string;
  geometry: AnnotationGeometry;
  contentText?: string;
  author?: string;
}

export interface DocumentRevision {
  id: string;
  documentId: string;
  version: number;
  revisionType: 'TextUpdate' | 'BytesUpdate' | 'AnnotationBake';
  filePath: string;
  contentText?: string | null;
  changeSummary?: string | null;
  createdAt: string;
}
