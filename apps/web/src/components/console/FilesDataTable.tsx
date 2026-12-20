import React, { useState, useMemo, useEffect } from 'react';
import {
  useReactTable,
  getCoreRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  flexRender,
  type SortingState,
  type RowSelectionState,
} from '@tanstack/react-table';
import {
  Search,
  Trash2,
  Upload,
  RefreshCw,
  HardDrive,
  CheckSquare,
  AlertCircle,
} from 'lucide-react';
import type { StorageObject } from '../../types';
import { filesColumns, type FilesTableMeta } from './files-columns';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '@/components/ui/select';
import {
  Table,
  TableHeader,
  TableRow,
  TableHead,
  TableBody,
  TableCell,
} from '@/components/ui/table';
import { useI18n } from '../../i18n/context';
import { extractFolderFromKey } from '../../lib/utils';

interface FilesDataTableProps {
  data: StorageObject[];
  isLoading: boolean;
  error?: Error | null;
  onRetry?: () => void;
  onRefresh: () => void;
  onOpenUpload: () => void;
  onPreview: (file: StorageObject) => void;
  onGenerateSignedUrl: (file: StorageObject) => void;
  onDelete: (key: string) => void;
  onBatchDelete: (keys: string[]) => void;
  hasNextPage?: boolean;
  hasPrevPage?: boolean;
  onNextPage?: () => void;
  onPrevPage?: () => void;
  pageIndex?: number;
  searchPrefix?: string;
  onSearchPrefixChange?: (prefix: string) => void;
}

export const FilesDataTable: React.FC<FilesDataTableProps> = ({
  data,
  isLoading,
  error,
  onRetry,
  onRefresh,
  onOpenUpload,
  onPreview,
  onGenerateSignedUrl,
  onDelete,
  onBatchDelete,
  hasNextPage,
  hasPrevPage,
  onNextPage,
  onPrevPage,
  pageIndex = 0,
  searchPrefix = '',
  onSearchPrefixChange,
}) => {
  const { t, locale } = useI18n();
  const [sorting, setSorting] = useState<SortingState>([{ id: 'uploadedAt', desc: true }]);
  const [globalFilter, setGlobalFilter] = useState(searchPrefix);
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [folderFilter, setFolderFilter] = useState<string>('all');
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});

  // Selections must never leak across pages, filters or refreshed data,
  // otherwise a batch delete can hit rows that are no longer visible.
  useEffect(() => {
    setRowSelection({});
  }, [data, pageIndex, searchPrefix, typeFilter, folderFilter]);

  // Sync external searchPrefix if changed outside
  useEffect(() => {
    setGlobalFilter(searchPrefix);
  }, [searchPrefix]);

  // Debounced notification to parent for server-side prefix querying
  useEffect(() => {
    if (!onSearchPrefixChange) return;
    const timer = setTimeout(() => {
      onSearchPrefixChange(globalFilter);
    }, 300);
    return () => clearTimeout(timer);
  }, [globalFilter, onSearchPrefixChange]);

  // Pastas únicas extraídas dos dados
  const folders = useMemo(() => {
    const set = new Set<string>();
    data.forEach((obj) => {
      const folder = extractFolderFromKey(obj.key);
      if (folder) {
        set.add(folder);
      }
    });
    return Array.from(set).sort();
  }, [data]);

  const typeOptions = useMemo(
    () => [
      { value: 'all', label: t.console.filterAll },
      { value: 'images', label: t.console.filterImages },
      { value: 'docs', label: t.console.filterDocs },
      { value: 'public', label: t.console.filterPublic },
      { value: 'private', label: t.console.filterPrivate },
    ],
    [t]
  );

  const folderOptions = useMemo(
    () => [
      { value: 'all', label: t.console.allFolders },
      ...folders.map((f) => ({ value: f, label: f })),
    ],
    [folders, t]
  );

  // Filtragem composta
  const filteredData = useMemo(() => {
    return data.filter((item) => {
      // 1. Filtro de tipo MIME
      if (typeFilter === 'images' && !item.mimeType.startsWith('image/')) return false;
      if (typeFilter === 'docs' && !item.mimeType.includes('pdf') && !item.mimeType.startsWith('text/')) return false;
      if (typeFilter === 'private' && !item.isPrivate) return false;
      if (typeFilter === 'public' && item.isPrivate) return false;

      // 2. Filtro de pasta
      if (folderFilter !== 'all') {
        const itemFolder = extractFolderFromKey(item.key);
        if (itemFolder !== folderFilter) return false;
      }

      // 3. Busca local por texto (se não for busca server-side via prefixo)
      if (!onSearchPrefixChange && globalFilter.trim()) {
        const term = globalFilter.toLowerCase();
        return item.key.toLowerCase().includes(term) || item.mimeType.toLowerCase().includes(term);
      }

      return true;
    });
  }, [data, typeFilter, folderFilter, globalFilter, onSearchPrefixChange]);

  const meta: FilesTableMeta = useMemo(
    () => ({
      t,
      locale,
      onPreview,
      onGenerateSignedUrl,
      onDelete,
    }),
    [t, locale, onPreview, onGenerateSignedUrl, onDelete]
  );

  const isServerPaginated = hasNextPage !== undefined || hasPrevPage !== undefined;

  const table = useReactTable({
    data: filteredData,
    columns: filesColumns,
    state: {
      sorting,
      rowSelection,
      ...(isServerPaginated
        ? {
            pagination: {
              pageIndex,
              pageSize: 50,
            },
          }
        : {}),
    },
    meta,
    enableRowSelection: true,
    getRowId: (row) => row.key,
    onRowSelectionChange: setRowSelection,
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    getSortedRowModel: getSortedRowModel(),
    manualPagination: isServerPaginated,
    pageCount: isServerPaginated ? (hasNextPage ? pageIndex + 2 : pageIndex + 1) : undefined,
    initialState: {
      pagination: {
        pageSize: 50,
      },
    },
  });

  const selectedRows = table.getSelectedRowModel().rows;
  const selectedCount = selectedRows.length;
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);

  const handleBatchDeleteClick = () => {
    if (selectedCount === 0) return;
    setBatchDeleteOpen(true);
  };

  const handleConfirmBatchDelete = () => {
    const keys = selectedRows.map((r) => r.original.key);
    onBatchDelete(keys);
    setRowSelection({});
    setBatchDeleteOpen(false);
  };

  return (
    <div className="flex flex-col gap-4">
      {/* 1. Barra de Ações Superiores: Busca, Filtros e Botões */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        {/* Campo de Busca */}
        <div className="relative flex-1 min-w-[200px] max-w-md">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 size-4 text-muted-foreground pointer-events-none" />
          <Input
            value={globalFilter}
            onChange={(e) => setGlobalFilter(e.target.value)}
            placeholder={t.console.searchPlaceholder}
            className="pl-9"
          />
        </div>

        {/* Filtros e Ações */}
        <div className="flex items-center gap-2 flex-wrap">
          {/* Filtro de Tipo */}
          <Select items={typeOptions} value={typeFilter} onValueChange={(val) => setTypeFilter(val ?? 'all')}>
            <SelectTrigger className="w-[140px]">
              <SelectValue placeholder="Tipo" />
            </SelectTrigger>
            <SelectContent>
              {typeOptions.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {/* Filtro de Pasta (se existirem) */}
          {folders.length > 0 && (
            <Select items={folderOptions} value={folderFilter} onValueChange={(val) => setFolderFilter(val ?? 'all')}>
              <SelectTrigger className="w-[130px]">
                <SelectValue placeholder="Pasta" />
              </SelectTrigger>
              <SelectContent>
                {folderOptions.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}

          {/* Atualizar */}
          <Button
            variant="outline"
            onClick={onRefresh}
            disabled={isLoading}
          >
            <RefreshCw className={isLoading ? 'animate-spin' : ''} />
            <span className="hidden sm:inline">{t.common.refresh}</span>
          </Button>

          {/* Botão Novo Upload */}
          <Button onClick={onOpenUpload}>
            <Upload />
            <span>{t.console.uploadButton}</span>
          </Button>
        </div>
      </div>

      {/* 2. Barra de Seleção em Lote (Quando linhas forem selecionadas) */}
      {selectedCount > 0 && (
        <div className="flex items-center justify-between p-2.5 rounded-lg bg-muted/70 border border-border/80 animate-in fade-in-50 duration-150">
          <div className="flex items-center gap-2 text-xs font-medium text-foreground">
            <CheckSquare className="size-4 text-primary" />
            <span>{t.console.filesSelected(selectedCount)}</span>
          </div>

          <Button
            variant="destructive"
            size="sm"
            onClick={handleBatchDeleteClick}
            className="h-7 text-xs gap-1.5"
          >
            <Trash2 className="size-3.5" />
            <span>{t.console.batchDelete}</span>
          </Button>
        </div>
      )}

      {/* 3. Tabela de Arquivos */}
      <div className="rounded-lg border border-border bg-card overflow-hidden">
        <Table>
          <TableHeader>
            {table.getHeaderGroups().map((headerGroup) => (
              <TableRow key={headerGroup.id}>
                {headerGroup.headers.map((header) => (
                  <TableHead key={header.id} className="text-xs font-semibold py-2.5">
                    {header.isPlaceholder
                      ? null
                      : flexRender(header.column.columnDef.header, header.getContext())}
                  </TableHead>
                ))}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {error ? (
              <TableRow>
                <TableCell colSpan={filesColumns.length} className="h-48 text-center">
                  <div className="flex flex-col items-center justify-center gap-2 text-muted-foreground">
                    <AlertCircle className="size-8 text-destructive/70" />
                    <p className="text-sm font-medium">{t.common.error}</p>
                    <p className="text-xs max-w-md break-words">{error.message}</p>
                    {onRetry && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={onRetry}
                        className="mt-2 text-xs"
                      >
                        <RefreshCw className="size-3.5 mr-1.5" />
                        {t.common.retry}
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ) : table.getRowModel().rows.length > 0 ? (
              table.getRowModel().rows.map((row) => (
                <TableRow
                  key={row.id}
                  data-state={row.getIsSelected() && 'selected'}
                  className="hover:bg-muted/40 transition-colors"
                >
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id} className="py-2">
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </TableCell>
                  ))}
                </TableRow>
              ))
            ) : (
              <TableRow>
                <TableCell colSpan={filesColumns.length} className="h-48 text-center">
                  <div className="flex flex-col items-center justify-center gap-2 text-muted-foreground">
                    <HardDrive className="size-8 opacity-40" />
                    <p className="text-sm font-medium">
                      {globalFilter || typeFilter !== 'all' || folderFilter !== 'all'
                        ? t.console.noFilesMatch
                        : t.console.noFilesFound}
                    </p>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={onOpenUpload}
                      className="mt-2 text-xs"
                    >
                      <Upload className="size-3.5 mr-1.5" />
                      {t.console.firstUpload}
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>

      {/* 4. Paginação Unificada (TanStack Table + TanStack Query) */}
      <div className="flex flex-col sm:flex-row items-center justify-between text-xs text-muted-foreground gap-3 px-1">
        <div>
          <span>
            {isServerPaginated
              ? `${t.console.page} ${pageIndex + 1} • ${t.console.filesCount(filteredData.length)}`
              : t.console.filesCount(filteredData.length)}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {isServerPaginated ? (
            <div className="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                onClick={onPrevPage}
                disabled={!hasPrevPage || isLoading}
                className="h-8 text-xs px-2.5 gap-1"
              >
                {t.console.previous}
              </Button>
              <span className="text-[11px] px-2 font-medium">
                {t.console.page} {pageIndex + 1}
              </span>
              <Button
                variant="outline"
                size="sm"
                onClick={onNextPage}
                disabled={!hasNextPage || isLoading}
                className="h-8 text-xs px-2.5 gap-1"
              >
                {t.console.next}
              </Button>
            </div>
          ) : table.getPageCount() > 1 ? (
            <div className="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                onClick={() => table.previousPage()}
                disabled={!table.getCanPreviousPage()}
                className="h-8 text-xs px-2.5"
              >
                {t.console.previous}
              </Button>
              <span className="text-[11px] px-2 font-medium">
                {table.getState().pagination.pageIndex + 1} / {table.getPageCount()}
              </span>
              <Button
                variant="outline"
                size="sm"
                onClick={() => table.nextPage()}
                disabled={!table.getCanNextPage()}
                className="h-8 text-xs px-2.5"
              >
                {t.console.next}
              </Button>
            </div>
          ) : null}
        </div>
      </div>

      <ConfirmDialog
        open={batchDeleteOpen}
        onOpenChange={setBatchDeleteOpen}
        title={t.console.batchDeleteTitle}
        description={t.console.batchDeleteConfirm(selectedCount)}
        confirmText={t.console.batchDeleteConfirmButton}
        cancelText={t.common.cancel}
        variant="destructive"
        onConfirm={handleConfirmBatchDelete}
      />
    </div>
  );
};
