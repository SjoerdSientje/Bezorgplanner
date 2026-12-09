/**
 * Eenvoudig data-rapport PDF voor Sientje (tabellen uit app-data).
 */
import React from "react";
import {
  Document,
  Page,
  Text,
  View,
  StyleSheet,
  pdf,
} from "@react-pdf/renderer";

const styles = StyleSheet.create({
  page: {
    padding: 36,
    fontSize: 10,
    fontFamily: "Helvetica",
    color: "#111",
  },
  title: {
    fontSize: 16,
    marginBottom: 4,
    fontFamily: "Helvetica-Bold",
  },
  subtitle: {
    fontSize: 9,
    color: "#555",
    marginBottom: 16,
  },
  sectionTitle: {
    fontSize: 11,
    fontFamily: "Helvetica-Bold",
    marginTop: 12,
    marginBottom: 6,
  },
  row: {
    flexDirection: "row",
    borderBottomWidth: 0.5,
    borderBottomColor: "#ddd",
    paddingVertical: 3,
  },
  headerRow: {
    flexDirection: "row",
    borderBottomWidth: 1,
    borderBottomColor: "#333",
    paddingBottom: 4,
    marginBottom: 2,
  },
  cell: {
    flexGrow: 1,
    flexBasis: 0,
    paddingRight: 4,
  },
  headerCell: {
    flexGrow: 1,
    flexBasis: 0,
    paddingRight: 4,
    fontFamily: "Helvetica-Bold",
  },
  note: {
    marginTop: 16,
    fontSize: 8,
    color: "#666",
  },
});

export type DataRapportTable = {
  title?: string;
  columns: string[];
  rows: Array<Array<string | number | null | undefined>>;
};

export type DataRapportInput = {
  title: string;
  subtitle?: string;
  tables: DataRapportTable[];
};

function RapportDoc({ input }: { input: DataRapportInput }) {
  return (
    <Document>
      <Page size="A4" style={styles.page}>
        <Text style={styles.title}>{input.title}</Text>
        {input.subtitle ? (
          <Text style={styles.subtitle}>{input.subtitle}</Text>
        ) : null}
        {input.tables.map((table, ti) => (
          <View key={ti} wrap={false}>
            {table.title ? (
              <Text style={styles.sectionTitle}>{table.title}</Text>
            ) : null}
            <View style={styles.headerRow}>
              {table.columns.map((c, ci) => (
                <Text key={ci} style={styles.headerCell}>
                  {c}
                </Text>
              ))}
            </View>
            {table.rows.map((row, ri) => (
              <View key={ri} style={styles.row}>
                {table.columns.map((_, ci) => (
                  <Text key={ci} style={styles.cell}>
                    {row[ci] == null || row[ci] === ""
                      ? "—"
                      : String(row[ci])}
                  </Text>
                ))}
              </View>
            ))}
          </View>
        ))}
        <Text style={styles.note}>
          Gegenereerd door Sientje · {new Date().toISOString()}
        </Text>
      </Page>
    </Document>
  );
}

export async function genereerDataRapportPdf(
  input: DataRapportInput
): Promise<Buffer> {
  const blob = await pdf(<RapportDoc input={input} />).toBlob();
  const ab = await blob.arrayBuffer();
  return Buffer.from(ab);
}
