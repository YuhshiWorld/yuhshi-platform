// Test stand-in for react-native-svg: renders the icon markup at the requested size and colour,
// as the real SvgXml does, so tests and the preview gallery can inspect it.
export function SvgXml({ xml, color, width, height }: { xml: string; color?: string; width?: number; height?: number }) {
  const sized = xml.replace('width="24" height="24"', `width="${width ?? 24}" height="${height ?? 24}"`);
  return (
    <span
      data-testid="svg"
      data-color={color}
      data-width={width}
      data-height={height}
      style={{ display: 'flex', color, width, height }}
      dangerouslySetInnerHTML={{ __html: sized }}
    />
  );
}

// The QR code draws squares with Svg and Rect: plain SVG elements in tests.
export default function Svg({ children, width, height, viewBox, ...rest }: { children?: React.ReactNode; width?: number; height?: number; viewBox?: string; [k: string]: unknown }) {
  return (
    <svg data-testid="svg" width={width} height={height} viewBox={viewBox} aria-label={rest.accessibilityLabel as string | undefined}>
      {children}
    </svg>
  );
}
export function Rect(props: { x?: number; y?: number; width?: number; height?: number; fill?: string }) {
  return <rect x={props.x} y={props.y} width={props.width} height={props.height} fill={props.fill} />;
}
