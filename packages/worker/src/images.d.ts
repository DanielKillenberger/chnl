declare module "*.svg" {
  const svg: string;
  export default svg;
}

declare module "*.png" {
  const png: ArrayBuffer;
  export default png;
}
