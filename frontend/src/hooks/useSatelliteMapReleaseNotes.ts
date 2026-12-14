import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { supabase } from "./useSupabase";
import {
  SATELLITE_MAP_RELEASE_SLUG,
  SATELLITE_MAP_VERSIONS,
  SATELLITE_MAP_VERSIONS_INTRO,
  type SatelliteMapVersion,
} from "../data/satelliteMapVersions";

export interface SatelliteMapReleaseNotes {
  intro: string;
  versions: SatelliteMapVersion[];
}

// What the page shows until an operator saves edited text.
export const DEFAULT_RELEASE_NOTES: SatelliteMapReleaseNotes = {
  intro: SATELLITE_MAP_VERSIONS_INTRO,
  versions: SATELLITE_MAP_VERSIONS,
};

const TABLE = "satellite_map_release_notes";
const QUERY_KEY = ["satellite-map-release-notes"];

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * Lays stored text over the defaults. The versions themselves (and their
 * order) come from the code; stored text only replaces their wording.
 */
export const mergeReleaseNotes = (stored: unknown): SatelliteMapReleaseNotes => {
  const content = (stored ?? {}) as {
    intro?: unknown;
    versions?: Partial<Record<keyof SatelliteMapVersion, unknown>>[];
  };
  const storedVersions = Array.isArray(content.versions) ? content.versions : [];
  return {
    intro:
      typeof content.intro === "string"
        ? content.intro
        : DEFAULT_RELEASE_NOTES.intro,
    versions: SATELLITE_MAP_VERSIONS.map((version) => {
      const edited = storedVersions.find((v) => v?.version === version.version);
      return {
        version: version.version,
        released:
          typeof edited?.released === "string"
            ? edited.released
            : version.released,
        changes: isStringList(edited?.changes) ? edited.changes : version.changes,
        knownIssues: isStringList(edited?.knownIssues)
          ? edited.knownIssues
          : version.knownIssues,
      };
    }),
  };
};

/** The release notes text, editable by operators on the release page. */
export function useSatelliteMapReleaseNotes() {
  const query = useQuery({
    queryKey: QUERY_KEY,
    queryFn: async () => {
      const { data, error } = await supabase
        .from(TABLE)
        .select("content")
        .eq("slug", SATELLITE_MAP_RELEASE_SLUG)
        .maybeSingle();
      if (error) throw error;
      return mergeReleaseNotes(data?.content);
    },
    staleTime: 5 * 60 * 1000,
    // The shipped text is a fine answer, so a failed read shows it right away.
    retry: false,
  });
  return {
    // A failed load still shows the text shipped with the page.
    notes: query.data ?? DEFAULT_RELEASE_NOTES,
    isLoading: query.isLoading,
  };
}

export function useSaveSatelliteMapReleaseNotes() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (notes: SatelliteMapReleaseNotes) => {
      const { error } = await supabase
        .from(TABLE)
        .upsert({ slug: SATELLITE_MAP_RELEASE_SLUG, content: notes });
      if (error) throw error;
    },
    onSuccess: (_, notes) => queryClient.setQueryData(QUERY_KEY, notes),
  });
}
