"use client";

interface PaginacionProps {
  paginaActual: number;
  totalPaginas: number;
  onCambiarPagina: (pagina: number) => void;
}

/** Controles de "Anterior / Página X de Y / Siguiente". No se muestra si todo cabe en una sola página. */
export default function Paginacion({ paginaActual, totalPaginas, onCambiarPagina }: PaginacionProps) {
  if (totalPaginas <= 1) return null;

  return (
    <div className="d-flex justify-content-between align-items-center mt-3">
      <button
        type="button"
        className="btn btn-outline-secondary btn-sm"
        disabled={paginaActual <= 1}
        onClick={() => onCambiarPagina(paginaActual - 1)}
      >
        Anterior
      </button>
      <span className="small text-muted">
        Página {paginaActual} de {totalPaginas}
      </span>
      <button
        type="button"
        className="btn btn-outline-secondary btn-sm"
        disabled={paginaActual >= totalPaginas}
        onClick={() => onCambiarPagina(paginaActual + 1)}
      >
        Siguiente
      </button>
    </div>
  );
}
