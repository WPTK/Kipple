import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { SettingsResults } from "./SettingsSearch";
import type { SettingEntry } from "./settingsIndex/types";

const entry = (e: Partial<SettingEntry> & Pick<SettingEntry, "id" | "label" | "group" | "section">): SettingEntry => ({ kind: "setting", ...e });

describe("a settings search result's place", () => {
  it("names the place once when the section is called the same as the group, and both when they differ", () => {
    render(
      <MemoryRouter>
        <SettingsResults
          query="x"
          found={[
            entry({ id: "a", label: "One", group: "advanced", section: "Advanced" }),
            entry({ id: "b", label: "Two", group: "statistics", section: "Stats settings" }),
            entry({ id: "c", label: "Three", group: "appearance", section: "Reading appearance" }),
          ]}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText("Setting in Advanced")).toBeTruthy();
    expect(screen.getByText("Setting in Stats settings")).toBeTruthy();
    expect(screen.getByText("Setting in Appearance, Reading appearance")).toBeTruthy();
  });
});
