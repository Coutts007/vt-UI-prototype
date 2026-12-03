// The capture build does not use the sheet (D56). Tests of the sheet path switch it back on for their own scope.
import { afterAll, beforeAll } from 'vitest';
import { CAPTURE_CONFIG } from '../../src/capture/config';

const config = CAPTURE_CONFIG as { useSheet: boolean };

/** Call inside a describe (or at the top of a file): the sheet is on for those tests, then restored. */
export function withSheet(): void {
  let before = false;
  beforeAll(() => {
    before = config.useSheet;
    config.useSheet = true;
  });
  afterAll(() => {
    config.useSheet = before;
  });
}
