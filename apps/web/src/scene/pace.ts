/** Drivers that draw on the processor: no graphics card, or none the browser may use. */
export const drawsInSoftware = (renderer: string): boolean => /swiftshader|llvmpipe|softpipe|software|basic render/i.test(renderer);

/** A frame this late is one the person feels in every click on the page. */
const LATE_MS = 120;
/** So many more late frames than timely ones: not a hiccup while the page loads. */
const ENOUGH = 8;

/**
 * Watches the time between two frames of a running animation and says `true`
 * once this computer cannot keep up with it.
 */
export function watchPace(): (gapMs: number) => boolean {
  let late = 0;
  return (gap) => {
    late = gap > LATE_MS ? late + 1 : Math.max(0, late - 1);
    return late >= ENOUGH;
  };
}
