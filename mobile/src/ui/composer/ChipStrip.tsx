import { useRef, useState, type ReactNode } from "react";
import { ScrollView, StyleSheet, View } from "react-native";

const GAP = 12;
/** What the line reaches past its place at each end, given back by its margins. */
const OVER = 8;
/** Room after the last chip, so that it scrolls clear of the edge. */
const AFTER = 24;

/**
 * Whether the chips and the last one's name fit in the line. Asked of the
 * width they take with the name, whether it is drawn now or not: the answer
 * is then the same either way, and the name does not come and go.
 */
export function namesFit({ room, chips, last, named }: { room: number; chips: number; last: number; named: boolean }): boolean {
  // Both ways of drawing are rounded to whole pixels of their own: the name comes back only with room to spare.
  return chips - AFTER + (named ? 0 : GAP + last + 2) <= room - OVER;
}

/**
 * The chat box's chips, in one line that scrolls. `last` is drawn with its
 * name while there is room for all of them, and as a mark after the line where
 * there is not: it stays in sight beside a long model name.
 */
export function ChipStrip({ children, last }: { children: ReactNode; last: ((named: boolean) => ReactNode) | null }) {
  const [named, setNamed] = useState(true);
  const size = useRef({ room: 0, chips: 0, last: 0 });
  const measured = (part: Partial<typeof size.current>) => {
    Object.assign(size.current, part);
    if (last && size.current.room && size.current.chips) setNamed(namesFit({ ...size.current, named }));
  };
  return (
    <View style={styles.line} onLayout={({ nativeEvent }) => measured({ room: nativeEvent.layout.width })}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" style={styles.strip} contentContainerStyle={styles.chips} onContentSizeChange={(chips) => measured({ chips })}>
        {children}
        {last && named ? <View onLayout={({ nativeEvent }) => { size.current.last = nativeEvent.layout.width; }}>{last(true)}</View> : null}
      </ScrollView>
      {last && !named ? <View style={styles.mark}>{last(false)}</View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  line: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", marginHorizontal: -OVER },
  // 6 pt above and below the 32 pt row, given back by the margins: the strip's frame is 44 pt tall, nothing moves.
  strip: { flex: 1, marginVertical: -6 },
  chips: { alignItems: "center", gap: GAP, minHeight: 44, paddingLeft: OVER, paddingRight: AFTER },
  mark: { paddingLeft: 4, paddingRight: OVER },
});
