// SPDX-License-Identifier: AGPL-3.0-only
// Shared geometry for the 3D cover and the real reader page that leave the shelf.
import type { CSSProperties } from 'react';

export type BookOpenOrigin = { x: number; y: number; width: number; height: number };

export function computeBookOpenLayout(origin?: BookOpenOrigin) {
  const viewportWidth = window.innerWidth || 390;
  const viewportHeight = window.innerHeight || 844;
  const landscape = viewportWidth > viewportHeight;
  const pages = landscape ? 2 : 1;
  const pageWidth = Math.min(230, viewportWidth * (landscape ? 0.3 : 0.44));
  const pageHeight = pageWidth * 1.5;
  const stageWidth = pageWidth * pages;
  const centerX = viewportWidth / 2;
  const centerY = viewportHeight / 2;
  const sourceX = origin ? origin.x + origin.width / 2 : centerX;
  const sourceY = origin ? origin.y + origin.height / 2 : centerY;
  const sourceWidth = origin?.width || pageWidth * 0.84;
  const sourceHeight = origin?.height || pageHeight * 0.84;
  const coverLeft = stageWidth - pageWidth;
  const coverCenterX = centerX - stageWidth / 2 + coverLeft + pageWidth / 2;
  const fillScale = Math.max(viewportWidth / stageWidth, viewportHeight / pageHeight) * 1.04;
  const coverStyle = {
    '--page-w': `${pageWidth}px`,
    '--open-h': `${pageHeight}px`,
    '--stage-w': `${stageWidth}px`,
    '--cover-left': `${coverLeft}px`,
    '--from-x': `${sourceX - coverCenterX}px`,
    '--from-y': `${sourceY - centerY}px`,
    '--from-sx': String(sourceWidth / pageWidth),
    '--from-sy': String(sourceHeight / pageHeight),
    '--fill-scale': String(fillScale),
  } as CSSProperties;
  const readerStyle = {
    '--reader-from-x': `${sourceX - centerX}px`,
    '--reader-from-y': `${sourceY - centerY}px`,
    '--reader-from-sx': String(sourceWidth / viewportWidth),
    '--reader-from-sy': String(sourceHeight / viewportHeight),
    '--reader-page-sx': String(stageWidth / viewportWidth),
    '--reader-page-sy': String(pageHeight / viewportHeight),
  } as CSSProperties;
  return { landscape, pages, pageWidth, pageHeight, stageWidth, coverLeft, fillScale, coverStyle, readerStyle };
}
