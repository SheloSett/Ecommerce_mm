import { Navigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext";

// Protege rutas de admin que requieren un permiso específico.
// SUPERADMIN siempre pasa. ADMIN necesita tener la key en su array de permisos.
// anyOf: alcanza con uno de esos permisos (09/12/2026, preguntas de Mercado Libre: Órdenes o Productos).
export default function RequirePermission({ permission, anyOf, children }) {
  const { user, isSuperAdmin } = useAuth();

  if (isSuperAdmin) return children;
  if (user?.permissions?.includes(permission)) return children;
  if (anyOf?.some((p) => user?.permissions?.includes(p))) return children;

  return <Navigate to="/admin" replace />;
}
