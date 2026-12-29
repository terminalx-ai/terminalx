import React from "react";
import { createRoot } from "react-dom/client";
import { View, Text } from "react-native";
import { ThemeProvider, useTheme } from "../../../src/ui/theme";
import NativeDocumentActions from "../../../src/ui/transcript-tools/NativeDocumentActions";

function Fixture() {
  const { palette } = useTheme();
  return <View style={{ backgroundColor: palette.page, minHeight: 900, padding: 24, gap: 24 }}>
    <Text style={{ color: palette.ink, fontSize: 22, fontWeight: "600" }}>Document preview</Text>
    <View style={{ backgroundColor: palette.card, borderColor: palette.border, borderWidth: 1, borderRadius: 16, padding: 20, gap: 20 }}>
      <Text style={{ color: palette.ink, fontSize: 16 }}>report.pdf</Text>
      <Text style={{ color: palette.muted }}>PDF document · 2.4 MB</Text>
      <NativeDocumentActions uri="file:///cache/report.pdf" mediaType="application/pdf" name="report.pdf" />
    </View>
    <View style={{ backgroundColor: palette.card, borderColor: palette.border, borderWidth: 1, borderRadius: 16, padding: 20, gap: 20 }}>
      <Text style={{ color: palette.ink, fontSize: 16 }}>archive.bin</Text>
      <NativeDocumentActions uri="file:///cache/archive.bin" mediaType="application/octet-stream" name="archive.bin" />
    </View>
  </View>;
}
createRoot(document.getElementById("root")!).render(<ThemeProvider><Fixture /></ThemeProvider>);
