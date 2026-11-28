// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  MESSAGES,
  MessagesProvider,
  en,
  formatText,
  resolveLocale,
  useMessages,
  zh,
  type Messages,
} from "./i18n.js";

/**
 * Collects the dotted paths of every string in a dictionary.
 *
 * @param value - The dictionary or one of its sections.
 * @param prefix - The path of the section.
 * @returns The paths of every string.
 */
function paths(value: unknown, prefix = ""): string[] {
  if (typeof value === "string") return [prefix];
  let out: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out = out.concat(paths(entry, prefix === "" ? key : `${prefix}.${key}`));
  }
  return out;
}

/**
 * Reads one dotted path out of a dictionary.
 *
 * @param messages - The dictionary.
 * @param path - The dotted path.
 * @returns The string, or undefined.
 */
function read(messages: Messages, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>(
      (current, key) => (current as Record<string, unknown>)[key],
      messages,
    );
}

function Consumer() {
  const messages = useMessages();
  return <p>{messages.board.title}</p>;
}

describe("the dictionaries", () => {
  it("has the same complete keys in both languages", () => {
    expect(paths(zh).sort()).toEqual(paths(en).sort());
    for (const path of paths(en)) {
      expect(read(en, path)).not.toBe("");
      expect(read(zh, path)).not.toBe("");
    }
  });

  it("provides the chosen locale through the provider", () => {
    render(
      <MessagesProvider locale="zh">
        <Consumer />
      </MessagesProvider>,
    );
    expect(screen.getByText("消息板")).toBeTruthy();
  });

  it("falls back to English without a provider", () => {
    render(<Consumer />);
    expect(screen.getByText("Board")).toBeTruthy();
  });
});

describe("the locale choice", () => {
  it("maps Chinese tags to zh and everything else to en", () => {
    expect(resolveLocale("zh-CN")).toBe("zh");
    expect(resolveLocale("zh")).toBe("zh");
    expect(resolveLocale("en-US")).toBe("en");
    expect(resolveLocale("fr-FR")).toBe("en");
    expect(resolveLocale(undefined)).toBe("en");
    expect(resolveLocale(null, "zh-TW")).toBe("zh");
    expect(resolveLocale("en", "zh")).toBe("en");
    expect(resolveLocale("  zh-Hans  ")).toBe("zh");
  });

  it("exposes both dictionaries", () => {
    expect(MESSAGES.en).toBe(en);
    expect(MESSAGES.zh).toBe(zh);
  });
});

describe("the placeholder formatter", () => {
  it("fills known placeholders and leaves unknown ones alone", () => {
    expect(formatText("a {b} c", { b: 2 })).toBe("a 2 c");
    expect(formatText("{missing}", {})).toBe("{missing}");
  });
});
