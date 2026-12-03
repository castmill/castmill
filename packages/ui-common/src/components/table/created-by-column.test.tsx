/** @jsxImportSource solid-js */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@solidjs/testing-library';
import { Table } from './table';
import { createdByColumn } from './created-by-column';

describe('createdByColumn', () => {
  afterEach(() => cleanup());

  it('shows who created each item, or a dash when unknown', () => {
    const column = createdByColumn(() => 'Created by');
    expect(column).toMatchObject({ key: 'created_by', sortable: false });

    render(() => (
      <Table
        columns={[{ key: 'name', title: 'Name' }, column]}
        data={[
          { id: '1', name: 'Morning', created_by: { id: 'u1', name: 'Ada' } },
          { id: '2', name: 'Legacy', created_by: null },
          { id: '3', name: 'Unnamed', created_by: { id: 'u2', name: null } },
        ]}
      />
    ));

    expect(screen.getByText('Created by')).toBeInTheDocument();
    expect(screen.getByText('Ada')).toHaveAttribute('data-created-by', 'u1');
    expect(screen.getAllByText('—')).toHaveLength(2);
  });
});
