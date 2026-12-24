declare module '*.js' {
  export default class RFB {
    constructor(
      target: HTMLElement,
      url: string,
      options?: { shared?: boolean; credentials?: { password: string } },
    );
    scaleViewport: boolean;
    resizeSession: boolean;
    showDotCursor: boolean;
    clipViewport: boolean;
    viewOnly: boolean;
    focus(): void;
    clipboardPasteFrom(text: string): void;
  }
}
