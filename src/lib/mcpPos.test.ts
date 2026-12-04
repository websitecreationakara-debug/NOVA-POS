import { describe, expect, it } from "vitest";
import { buildTableQuery, sameSecret, visibleColumns } from "./mcpPos";

const customerCols = ["id", "name", "phone", "email", "address", "state", "gender", "created_at"];
const orderCols = ["id", "total", "status", "customer_name", "customer_phone", "list_at"];

describe("visibleColumns", () => {
  it("hides contact details", () => {
    expect(visibleColumns("customers", customerCols)).toEqual(["id", "name", "state", "gender", "created_at"]);
  });
  it("returns nothing for a table that is not listed", () => {
    expect(visibleColumns("profiles", ["id", "email"])).toEqual([]);
  });
});

describe("buildTableQuery", () => {
  it("never selects a hidden column by default", () => {
    const q = buildTableQuery({ table: "customers" }, customerCols);
    expect(q.get("select")).toBe("id,name,state,gender,created_at");
  });

  it("refuses to read, filter or sort by a hidden column", () => {
    expect(() => buildTableQuery({ table: "customers", columns: ["phone"] }, customerCols)).toThrow();
    expect(() =>
      buildTableQuery({ table: "customers", filters: [{ column: "phone", op: "like", value: "%85%" }] }, customerCols)
    ).toThrow();
    expect(() => buildTableQuery({ table: "orders", order_by: "customer_phone" }, orderCols)).toThrow();
  });

  it("refuses tables that are not listed", () => {
    expect(() => buildTableQuery({ table: "profiles" }, ["id"])).toThrow(/not available/);
    expect(() => buildTableQuery({ table: "constructor" }, ["id"])).toThrow(/not available/);
  });

  it("refuses odd column names", () => {
    expect(() => buildTableQuery({ table: "orders", columns: ["id,customer_phone"] }, orderCols)).toThrow();
    expect(() => buildTableQuery({ table: "orders", columns: ["id)&select=*"] }, orderCols)).toThrow();
  });

  it("builds filters, order and a capped limit", () => {
    const q = buildTableQuery(
      {
        table: "orders",
        filters: [
          { column: "list_at", op: "gte", value: "2026-12-01T00:00:00+07:00" },
          { column: "status", op: "in", value: ["paid", 'we"ird,one'] },
          { column: "customer_name", op: "is", value: null },
        ],
        order_by: "total",
        descending: true,
        limit: 99999,
        offset: -5,
      },
      orderCols
    );
    expect(q.getAll("list_at")).toEqual(["gte.2026-12-01T00:00:00+07:00"]);
    expect(q.get("status")).toBe('in.("paid","we\\"ird,one")');
    expect(q.get("customer_name")).toBe("is.null");
    expect(q.get("order")).toBe("total.desc");
    expect(q.get("limit")).toBe("500");
    expect(q.get("offset")).toBe("0");
  });

  it("rejects an unknown operator and object values", () => {
    expect(() =>
      buildTableQuery({ table: "orders", filters: [{ column: "total", op: "drop" as never, value: 1 }] }, orderCols)
    ).toThrow();
    expect(() =>
      buildTableQuery({ table: "orders", filters: [{ column: "total", op: "eq", value: { a: 1 } }] }, orderCols)
    ).toThrow();
  });
});

describe("sameSecret", () => {
  it("matches only identical text", () => {
    expect(sameSecret("Bearer abc", "Bearer abc")).toBe(true);
    expect(sameSecret("Bearer abc", "Bearer abd")).toBe(false);
    expect(sameSecret("Bearer abc", "Bearer ab")).toBe(false);
  });
});
