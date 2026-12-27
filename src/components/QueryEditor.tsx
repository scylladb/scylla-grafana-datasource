import React, { ChangeEvent } from 'react';
import { Combobox, ComboboxOption, InlineField, InlineFieldRow, Input, Checkbox } from '@grafana/ui';
import { QueryEditorProps } from '@grafana/data';
import { DataSource } from '../datasource';
import { Consistency, CONSISTENCY_LEVELS, DEFAULT_CONSISTENCY, MyDataSourceOptions, MyQuery } from '../types';

const consistencyOptions = CONSISTENCY_LEVELS.map((value) => ({ label: value, value }));

type Props = QueryEditorProps<DataSource, MyQuery, MyDataSourceOptions> & {
  /** Set by Grafana when the editor is used for an annotation. */
  annotation?: unknown;
};

export function QueryEditor({ query, onChange, onRunQuery, annotation }: Props) {
  const onQueryTextChange = (event: ChangeEvent<HTMLInputElement>) => {
    onChange({ ...query, queryText: event.target.value });
  };

  const onHostChange = (event: ChangeEvent<HTMLInputElement>) => {
    onChange({ ...query, queryHost: event.target.value });
    // executes the query
    onRunQuery();
  };

  const onallHostChange = (event: ChangeEvent<HTMLInputElement>) => {
    onChange({ ...query, allHosts: event.target.checked });
    // executes the query
    onRunQuery();
  };

  const onTimeSeriesChange = (event: ChangeEvent<HTMLInputElement>) => {
    onChange({ ...query, format: event.target.checked ? 'time_series' : 'table' });
    // executes the query
    onRunQuery();
  };

  const onConsistencyChange = (option: ComboboxOption<Consistency>) => {
    onChange({ ...query, consistency: option.value });
    // executes the query
    onRunQuery();
  };
  const { queryText, queryHost, allHosts, format, consistency } = query;

  return (
    <InlineFieldRow>
      <InlineField label="Query Text" labelWidth={16} tooltip="A CQL Query">
        <Input onChange={onQueryTextChange} value={queryText || ''}  width={60}/>
      </InlineField>
	  <Checkbox onChange={onallHostChange} value={allHosts} label="All host" description="Read from all hosts"/>
      {!annotation && (
        <Checkbox
          onChange={onTimeSeriesChange}
          value={format === 'time_series'}
          label="Time series"
          description="One series per text value, for graphs and alerts"
        />
      )}
      <InlineField label="Hosts">
        <Input onChange={onHostChange} value={queryHost} width={8} />
      </InlineField>
      <InlineField label="Consistency">
        <Combobox
          aria-label="Consistency"
          options={consistencyOptions}
          value={consistency || DEFAULT_CONSISTENCY}
          onChange={onConsistencyChange}
          width={20}
        />
      </InlineField>
    </InlineFieldRow>
  );
}
