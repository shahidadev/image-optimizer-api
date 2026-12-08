declare module 'decode-ico' {
  export interface IcoImageLayer {
    width: number;
    height: number;
    bpp: number;
    type: 'png' | 'bmp';
    data: Uint8Array | Uint8ClampedArray;
    hotspot: { x: number; y: number } | null;
  }

  export default function decodeIco(input: Buffer | Uint8Array | ArrayBuffer): IcoImageLayer[];
}

declare module '@jsquash/jxl/decode.js' {
  export function init(wasmModule?: WebAssembly.Module): Promise<unknown>;
  export default function decode(buffer: ArrayBuffer): Promise<ImageData>;
}
