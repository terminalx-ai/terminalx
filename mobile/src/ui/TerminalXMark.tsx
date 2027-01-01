import { useId } from "react";
import Svg, { Defs, LinearGradient, Path, Rect, Stop } from "react-native-svg";
import { markAt } from "./terminalx-mark";

// A square viewBox keeps the small underlines on the pixel grid.
/** iOS rounds an app icon's corners by this share of its width. */
const CORNER = 0.2237;

/**
 * The TerminalX logo inside the app: the light mark on its black
 * tile, in every theme. It is a drawing of a fixed size, so it is sharp at
 * every screen density and does not grow with the text size (PRO-563). The
 * tile has a hairline of light around it, which is what shows its edge on a
 * dark page.
 */
export function TerminalXMark({ size = 72, testID }: { size?: number; testID?: string }) {
  const id = useId();
  const tileId = `terminalx-mark-tile-${id}`;
  const inkId = `terminalx-mark-ink-${id}`;
  const { box, strokes } = markAt(size);
  const [left, top, tile] = box.split(" ").map(Number);
  const unit = tile / size;
  return <Svg testID={testID} width={size} height={size} viewBox={box} fill="none" accessible accessibilityRole="image" accessibilityLabel="TerminalX">
    <Defs>
      <LinearGradient id={tileId} gradientUnits="userSpaceOnUse" x1={0} y1={top} x2={0} y2={top + tile * 0.78}>
        <Stop offset={0} stopColor="#1d1d1d" />
        <Stop offset={1} stopColor="#000000" />
      </LinearGradient>
      {/* In the drawing's own units: the underscore is a level line, whose own box has no height to fade over. */}
      <LinearGradient id={inkId} gradientUnits="userSpaceOnUse" x1={0} y1={top + tile * 0.26} x2={0} y2={top + tile * 0.74}>
        <Stop offset={0} stopColor="#ffffff" />
        <Stop offset={1} stopColor="#cbcbcb" />
      </LinearGradient>
    </Defs>
    <Rect x={left} y={top} width={tile} height={tile} rx={tile * CORNER} fill={`url(#${tileId})`} />
    <Rect x={left + unit / 2} y={top + unit / 2} width={tile - unit} height={tile - unit} rx={tile * CORNER - unit / 2} stroke="#ffffff" strokeOpacity={0.14} strokeWidth={unit} />
    {strokes.map((stroke) => <Path key={stroke.d} d={stroke.d} stroke={`url(#${inkId})`} strokeWidth={stroke.width} strokeOpacity={stroke.opacity} strokeLinecap="square" strokeLinejoin="miter" />)}
  </Svg>;
}
