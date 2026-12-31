import { useMemo } from "react";
import { Select, type SelectProps } from "antd";

import { useHomeStats } from "../hooks/useHomeReadModels";
import { InlineLoadError, InlineSkeleton } from "./SectionStates";

/**
 * Author names for a dataset, one entry per author. Names of existing
 * contributors are suggested once they arrive; any other name can be typed, also
 * before they arrive or when they fail to load.
 */
export default function AuthorSelect(props: SelectProps<string[]>) {
  const { data: stats, isError, refetch } = useHomeStats();
  const options = useMemo(
    () => stats?.contributor_names.map((name) => ({ label: name, value: name })),
    [stats],
  );

  return (
    <Select<string[]>
      {...props}
      mode="tags"
      className="w-full"
      options={options}
      placeholder="Enter author names separately (e.g. 'John Smith')"
      // The status sits below the list, because names already entered are listed too.
      notFoundContent={options ? undefined : <></>}
      popupRender={(menu) => (
        <>
          {menu}
          {!options && (
            <div className="px-3 py-2">
              {isError ? (
                <InlineLoadError message="Author suggestions couldn’t load." onRetry={() => refetch()} />
              ) : (
                <InlineSkeleton label="Loading author suggestions" className="h-4 w-full" />
              )}
            </div>
          )}
        </>
      )}
    />
  );
}
