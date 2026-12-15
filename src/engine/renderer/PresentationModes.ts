// Keep the first four indices stable for existing settings and saved scenes.
export const PRESENTATION_MODES = [0, 1, 2, 3, 4, 6, 8, 12, 16, 24, 32] as const;
export type PresentationMode = (typeof PRESENTATION_MODES)[number];
