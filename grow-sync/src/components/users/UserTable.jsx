import { userDisplayName, userInitials } from '../../utils/userDisplay.mjs';
import React, { useEffect, useMemo, useState } from "react";
import {
  Avatar, Button, Checkbox, Divider, Drawer,
  Input, Popconfirm, Select, Space, Table, message,
} from "antd";
import { useMediaQuery } from 'react-responsive';
import api from "../../services/apiClient";
import { updateUserPermissions, getInvitations, cancelInvitation } from '../../services/authService';
import { PERMISSIONS, ROLE_PERMISSIONS } from '../../constants/permissions';
import { hasPermission } from "../../utils/permissions";
import { getUserFriendlyError } from "../../utils/userFriendlyErrors";
import { ROLE_OPTIONS, roleLabel } from '../../constants/roles.mjs';
import { StatusBadge, EmptyState, LoadingState } from '../../components/ui';
import { CloseOutlined, EditOutlined, AppIcons } from '../../components/AppIcons';
import { invStatus, INV_STATUS_TONE, INV_STATUS_LABEL } from '../../features/users/invitationStatus.mjs';

const PERMISSION_GROUPS = {
  "Análisis de suelo": [PERMISSIONS.SOIL_ANALYSIS_VIEW,PERMISSIONS.SOIL_ANALYSIS_CREATE,PERMISSIONS.SOIL_ANALYSIS_EDIT,PERMISSIONS.SOIL_ANALYSIS_DISABLE,PERMISSIONS.SOIL_ANALYSIS_ENABLE,PERMISSIONS.SOIL_ANALYSIS_VIEW_DISABLED],
  Planificaciones: [PERMISSIONS.PLANNING_VIEW,PERMISSIONS.PLANNING_CREATE,PERMISSIONS.PLANNING_EDIT,PERMISSIONS.PLANNING_EXECUTE,PERMISSIONS.PLANNING_DISABLE,PERMISSIONS.PLANNING_ENABLE,PERMISSIONS.PLANNING_VIEW_DISABLED],
  Inventario: [PERMISSIONS.INVENTORY_VIEW,PERMISSIONS.INVENTORY_VIEW_DISABLED,PERMISSIONS.INVENTORY_CREATE,PERMISSIONS.INVENTORY_EDIT,PERMISSIONS.INVENTORY_DISABLE,PERMISSIONS.INVENTORY_ENABLE],
  Lotes: [PERMISSIONS.LOTS_VIEW,PERMISSIONS.LOTS_VIEW_DISABLED,PERMISSIONS.LOTS_CREATE,PERMISSIONS.LOTS_EDIT,PERMISSIONS.LOTS_DISABLE,PERMISSIONS.LOTS_ENABLE],
  Recetas: [PERMISSIONS.RECIPES_VIEW,PERMISSIONS.RECIPES_CREATE,PERMISSIONS.RECIPES_EDIT,PERMISSIONS.RECIPES_DISABLE,PERMISSIONS.RECIPES_ENABLE,PERMISSIONS.RECIPES_VIEW_DISABLED],
  "Registros de uso": [PERMISSIONS.USAGE_VIEW,PERMISSIONS.USAGE_VIEW_DISABLED,PERMISSIONS.USAGE_CREATE,PERMISSIONS.USAGE_EDIT,PERMISSIONS.USAGE_DISABLE,PERMISSIONS.USAGE_ENABLE],
  Cosecha: [PERMISSIONS.HARVEST_VIEW,PERMISSIONS.HARVEST_VIEW_DISABLED,PERMISSIONS.HARVEST_CREATE,PERMISSIONS.HARVEST_EDIT,PERMISSIONS.HARVEST_DISABLE,PERMISSIONS.HARVEST_ENABLE],
  Vehículos: [PERMISSIONS.VEHICLES_VIEW,PERMISSIONS.VEHICLES_VIEW_DISABLED,PERMISSIONS.VEHICLES_CREATE,PERMISSIONS.VEHICLES_EDIT,PERMISSIONS.VEHICLES_DISABLE,PERMISSIONS.VEHICLES_ENABLE],
};

const PERMISSION_LABELS = {
  [PERMISSIONS.SOIL_ANALYSIS_VIEW]: 'Ver análisis de suelo',
  [PERMISSIONS.SOIL_ANALYSIS_CREATE]: 'Cargar análisis de suelo',
  [PERMISSIONS.SOIL_ANALYSIS_EDIT]: 'Editar análisis de suelo',
  [PERMISSIONS.SOIL_ANALYSIS_DISABLE]: 'Deshabilitar análisis de suelo',
  [PERMISSIONS.SOIL_ANALYSIS_ENABLE]: 'Restaurar análisis de suelo',
  [PERMISSIONS.SOIL_ANALYSIS_VIEW_DISABLED]: 'Ver análisis de suelo deshabilitados',
  [PERMISSIONS.PLANNING_VIEW]: 'Ver planificaciones',
  [PERMISSIONS.PLANNING_VIEW_DISABLED]: 'Ver planificaciones deshabilitadas',
  [PERMISSIONS.PLANNING_CREATE]: 'Crear planificaciones',
  [PERMISSIONS.PLANNING_EDIT]: 'Editar planificaciones',
  [PERMISSIONS.PLANNING_EXECUTE]: 'Ejecutar tareas asignadas',
  [PERMISSIONS.PLANNING_DISABLE]: 'Deshabilitar planificaciones',
  [PERMISSIONS.PLANNING_ENABLE]: 'Restaurar planificaciones',
  [PERMISSIONS.INVENTORY_VIEW]: 'Ver inventario',
  [PERMISSIONS.INVENTORY_VIEW_DISABLED]: 'Ver productos deshabilitados',
  [PERMISSIONS.INVENTORY_CREATE]: 'Crear productos',
  [PERMISSIONS.INVENTORY_EDIT]: 'Editar productos',
  [PERMISSIONS.INVENTORY_DISABLE]: 'Deshabilitar productos',
  [PERMISSIONS.INVENTORY_ENABLE]: 'Restaurar productos',
  [PERMISSIONS.LOTS_VIEW]: 'Ver lotes',
  [PERMISSIONS.LOTS_VIEW_DISABLED]: 'Ver lotes deshabilitados',
  [PERMISSIONS.LOTS_CREATE]: 'Crear lotes',
  [PERMISSIONS.LOTS_EDIT]: 'Editar lotes',
  [PERMISSIONS.LOTS_DISABLE]: 'Deshabilitar lotes',
  [PERMISSIONS.LOTS_ENABLE]: 'Restaurar lotes',
  [PERMISSIONS.RECIPES_VIEW]: 'Ver',
  [PERMISSIONS.RECIPES_CREATE]: 'Crear',
  [PERMISSIONS.RECIPES_EDIT]: 'Editar',
  [PERMISSIONS.RECIPES_DISABLE]: 'Deshabilitar',
  [PERMISSIONS.RECIPES_ENABLE]: 'Habilitar',
  [PERMISSIONS.RECIPES_VIEW_DISABLED]: 'Ver deshabilitadas',
  [PERMISSIONS.USAGE_VIEW]: 'Ver registros de uso',
  [PERMISSIONS.USAGE_VIEW_DISABLED]: 'Ver registros de uso deshabilitados',
  [PERMISSIONS.USAGE_CREATE]: 'Crear registros de uso',
  [PERMISSIONS.USAGE_EDIT]: 'Editar registros de uso',
  [PERMISSIONS.USAGE_DISABLE]: 'Deshabilitar registros de uso',
  [PERMISSIONS.USAGE_ENABLE]: 'Habilitar registros de uso',
  [PERMISSIONS.HARVEST_VIEW]: 'Ver cosechas',
  [PERMISSIONS.HARVEST_VIEW_DISABLED]: 'Ver cosechas deshabilitadas',
  [PERMISSIONS.HARVEST_CREATE]: 'Crear cosechas',
  [PERMISSIONS.HARVEST_EDIT]: 'Editar cosechas',
  [PERMISSIONS.HARVEST_DISABLE]: 'Deshabilitar cosechas',
  [PERMISSIONS.HARVEST_ENABLE]: 'Restaurar cosechas',
  [PERMISSIONS.VEHICLES_VIEW]: 'Ver vehículos',
  [PERMISSIONS.VEHICLES_VIEW_DISABLED]: 'Ver vehículos deshabilitados',
  [PERMISSIONS.VEHICLES_CREATE]: 'Crear vehículos',
  [PERMISSIONS.VEHICLES_EDIT]: 'Editar vehículos',
  [PERMISSIONS.VEHICLES_DISABLE]: 'Deshabilitar vehículos',
  [PERMISSIONS.VEHICLES_ENABLE]: 'Restaurar vehículos',
};

const ROLE_BADGE_TONE = { 0: 'neutral', 1: 'success', 2: 'warning', 3: 'info' };

// ─── Detail panel ─────────────────────────────────────────────────────────────
function UserDetailPanel({ user, onClose, canChangeRole, canManagePermissions, onRoleChange, onEditPermissions, updatingId }) {
  const getId = (r) => r?.id ?? r?._id;
  const isAdmin = Number(user.role) === 3;
  const isCustom = Array.isArray(user.custom_permissions) && user.custom_permissions.length > 0;
  const effectivePerms = isCustom
    ? user.custom_permissions
    : ROLE_PERMISSIONS[Number(user.role)] || [];

  return (
    <aside className="gs-users-panel" aria-label="Detalle del usuario">
      <div className="gs-users-panel-hd">
        <div className="gs-users-panel-identity">
          <Avatar
            size={44}
            className={`gs-users-panel-avatar${user.enabled === false ? ' gs-users-panel-avatar--off' : ''}`}
          >
            {userInitials(user)}
          </Avatar>
          <div style={{ minWidth: 0 }}>
            <div className="gs-users-panel-name">{userDisplayName(user)}</div>
            <div className="gs-users-panel-email">{user.email}</div>
          </div>
        </div>
        <Button type="text" size="small" icon={<CloseOutlined />} onClick={onClose} aria-label="Cerrar detalle" />
      </div>

      <div className="gs-users-panel-sec">
        <p className="gs-users-panel-sec-title">Acceso</p>
        <dl className="gs-users-panel-dl">
          <div className="gs-users-panel-row">
            <dt>Rol</dt>
            <dd>
              {canChangeRole && !isAdmin ? (
                <Select
                  value={Number(user.role)}
                  options={ROLE_OPTIONS.filter(o => o.value !== 3)}
                  loading={updatingId === getId(user)}
                  onChange={v => onRoleChange(getId(user), v)}
                  size="small"
                  style={{ minWidth: 130 }}
                />
              ) : (
                <StatusBadge tone={ROLE_BADGE_TONE[Number(user.role)] || 'neutral'}>
                  {roleLabel(user.role)}
                </StatusBadge>
              )}
            </dd>
          </div>
          <div className="gs-users-panel-row">
            <dt>Estado</dt>
            <dd>
              <StatusBadge tone={user.enabled !== false ? 'success' : 'neutral'}>
                {user.enabled !== false ? 'Activo' : 'Deshabilitado'}
              </StatusBadge>
            </dd>
          </div>
        </dl>
      </div>

      {isAdmin && (
        <div className="gs-users-panel-sec">
          <StatusBadge tone="info">Acceso completo al sistema</StatusBadge>
        </div>
      )}

      {!isAdmin && (
        <div className="gs-users-panel-sec">
          <p className="gs-users-panel-sec-title">
            Permisos
            {isCustom
              ? <span className="gs-users-perm-src gs-users-perm-src--custom"> · Personalizados</span>
              : <span className="gs-users-perm-src"> · Del rol</span>}
          </p>
          {Object.entries(PERMISSION_GROUPS).map(([groupName, perms]) => {
            const granted = perms.filter(p => effectivePerms.includes(p));
            return (
              <div key={groupName} className="gs-users-perm-mod">
                <div className="gs-users-perm-mod-head">
                  <span className="gs-users-perm-mod-name">{groupName}</span>
                </div>
                {granted.length > 0 ? (
                  <div className="gs-users-perm-tags">
                    {granted.map(p => (
                      <span key={p} className="gs-users-perm-tag">{PERMISSION_LABELS[p]}</span>
                    ))}
                  </div>
                ) : (
                  <span className="gs-users-perm-none">Sin acceso</span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {canManagePermissions && !isAdmin && (
        <div className="gs-users-panel-actions">
          <Button block icon={<EditOutlined />} onClick={() => onEditPermissions(user)}>
            Editar permisos
          </Button>
        </div>
      )}
    </aside>
  );
}

const fmtDate = (iso) => {
  if (!iso) return '—';
  try { return new Date(iso).toLocaleDateString('es-AR', { day: '2-digit', month: 'short', year: 'numeric' }); }
  catch { return '—'; }
};

// ─── Main component ───────────────────────────────────────────────────────────
const UserTable = ({ invitationsRefreshKey = 0 }) => {
  // === Existing state (unchanged) ===
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(false);
  const [updatingId, setUpdatingId] = useState(null);
  const [permissionsDrawerOpen, setPermissionsDrawerOpen] = useState(false);
  const [selectedUser, setSelectedUser] = useState(null);
  const [selectedPermissions, setSelectedPermissions] = useState([]);
  const [savingPermissions, setSavingPermissions] = useState(false);

  // === New UI state ===
  const [panelUser, setPanelUser] = useState(null);
  const [detailDrawerOpen, setDetailDrawerOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState(null);
  const [statusFilter, setStatusFilter] = useState(null);
  const [activeTab, setActiveTab] = useState('users');

  // === Invitations state ===
  const [invitations, setInvitations] = useState([]);
  const [invLoading, setInvLoading] = useState(false);
  const [invStatusFilter, setInvStatusFilter] = useState(null);
  const [cancellingId, setCancellingId] = useState(null);

  const isMobile = useMediaQuery({ maxWidth: 767 });
  const noPanel = useMediaQuery({ maxWidth: 1099 });

  const currentUser = JSON.parse(localStorage.getItem("user") || "null");
  const canChangeRole = hasPermission(currentUser, PERMISSIONS.USERS_CHANGE_ROLE);
  const canManagePermissions = hasPermission(currentUser, PERMISSIONS.USERS_PERMISSIONS);

  const getId = (r) => r?.id ?? r?._id;
  const rowKey = (r) => getId(r) ?? r?.email;

  useEffect(() => { fetchUsers(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { fetchInvitations(); }, [invitationsRefreshKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep panel in sync with users state after updates
  useEffect(() => {
    if (panelUser) {
      const updated = users.find(u => getId(u) === getId(panelUser));
      if (updated) setPanelUser(updated);
    }
  }, [users]); // eslint-disable-line react-hooks/exhaustive-deps

  // === Invitations logic ===
  const fetchInvitations = async () => {
    setInvLoading(true);
    try {
      const data = await getInvitations();
      setInvitations(data);
    } catch (err) {
      console.error("→ invitations list error:", err);
      message.error(getUserFriendlyError(err, "No se pudieron cargar las invitaciones."));
    } finally {
      setInvLoading(false);
    }
  };

  const handleCancelInvitation = async (id) => {
    setCancellingId(id);
    try {
      await cancelInvitation(id);
      message.success('Invitación cancelada');
      fetchInvitations();
    } catch (err) {
      message.error(getUserFriendlyError(err, 'No se pudo cancelar la invitación.'));
    } finally {
      setCancellingId(null);
    }
  };

  // === Existing logic (unchanged) ===
  const fetchUsers = async () => {
    setLoading(true);
    try {
      const { data } = await api.get("/users");
      const list = Array.isArray(data) ? data : data?.items || data?.data || [];
      setUsers(list);
    } catch (err) {
      console.error("→ users list error:", err);
      message.error(getUserFriendlyError(err, "No se pudieron cargar los usuarios."));
    } finally {
      setLoading(false);
    }
  };

  const handleRoleChange = async (userId, newRole) => {
    setUpdatingId(userId);
    const prev = users;
    setUsers(arr => arr.map(u => getId(u) === userId ? { ...u, role: newRole, custom_permissions: null } : u));
    try {
      await api.put(`/users/${userId}/role`, { role: newRole });
      await api.put(`/users/${userId}/permissions`, { custom_permissions: null });
      message.success("Rol actualizado");
    } catch (err) {
      console.error("→ update role error:", err);
      setUsers(prev);
      message.error(getUserFriendlyError(err, "No se pudo actualizar el rol."));
    } finally {
      setUpdatingId(null);
    }
  };

  const openPermissionsDrawer = (user) => {
    setSelectedUser(user);
    const permissionsToShow = Array.isArray(user.custom_permissions)
      ? user.custom_permissions
      : ROLE_PERMISSIONS[Number(user.role)] || [];
    setSelectedPermissions(permissionsToShow);
    setPermissionsDrawerOpen(true);
  };

  const handleSavePermissions = async () => {
    if (!selectedUser) return;
    try {
      setSavingPermissions(true);
      await updateUserPermissions(getId(selectedUser), selectedPermissions);
      setUsers(prev => prev.map(u =>
        getId(u) === getId(selectedUser) ? { ...u, custom_permissions: selectedPermissions } : u
      ));
      message.success("Permisos actualizados");
      setPermissionsDrawerOpen(false);
    } catch (err) {
      console.error(err);
      message.error(getUserFriendlyError(err, "No se pudieron actualizar los permisos."));
    } finally {
      setSavingPermissions(false);
    }
  };

  // === New helpers ===
  const filteredUsers = useMemo(() => users.filter(u => {
    if (search.trim()) {
      const q = search.toLowerCase();
      if (!(u.full_name || '').toLowerCase().includes(q) && !(u.email || '').toLowerCase().includes(q)) return false;
    }
    if (roleFilter !== null && roleFilter !== undefined) {
      if (String(u.role) !== String(roleFilter)) return false;
    }
    if (statusFilter === 'active' && u.enabled === false) return false;
    if (statusFilter === 'disabled' && u.enabled !== false) return false;
    return true;
  }), [users, search, roleFilter, statusFilter]);

  const selectUser = (user) => {
    setPanelUser(user);
    if (noPanel) setDetailDrawerOpen(true);
  };

  const closePanel = () => {
    setPanelUser(null);
    setDetailDrawerOpen(false);
  };

  const handleEditPermissionsFromPanel = (user) => {
    openPermissionsDrawer(user);
    if (noPanel) setDetailDrawerOpen(false);
  };

  const totalActive = users.filter(u => u.enabled !== false).length;
  const totalDisabled = users.filter(u => u.enabled === false).length;
  const totalAdmins = users.filter(u => Number(u.role) === 3).length;
  const now = new Date();
  const totalPending = invitations.filter(inv => !inv.used && !inv.cancelled_at && new Date(inv.expires_at) > now).length;

  const filteredInvitations = useMemo(() => {
    if (!invStatusFilter) return invitations;
    return invitations.filter(inv => invStatus(inv) === invStatusFilter);
  }, [invitations, invStatusFilter]);

  const ROLE_TONE = { 0: 'neutral', 1: 'success', 2: 'warning', 3: 'info' };

  // === Table columns ===
  const columns = [
    {
      title: 'Usuario',
      key: 'identity',
      render: (_, u) => (
        <div className="gs-users-cell-user">
          <Avatar
            size={34}
            className={`gs-users-avatar${u.enabled === false ? ' gs-users-avatar--off' : ''}`}
          >
            {userInitials(u)}
          </Avatar>
          <div className="gs-users-cell-info">
            <div
              className="gs-users-cell-name"
              style={u.enabled === false ? { color: 'var(--gs-text-disabled)' } : undefined}
            >
              {userDisplayName(u)}
            </div>
            {u.full_name?.trim() && <div className="gs-users-cell-email">{u.email}</div>}
          </div>
        </div>
      ),
    },
    {
      title: 'Rol',
      key: 'role',
      width: '14%',
      render: (_, u) => (
        <StatusBadge tone={ROLE_TONE[Number(u.role)] || 'neutral'}>
          {roleLabel(u.role)}
        </StatusBadge>
      ),
    },
    {
      title: 'Estado',
      key: 'status',
      width: '12%',
      render: (_, u) => (
        <StatusBadge tone={u.enabled !== false ? 'success' : 'neutral'}>
          {u.enabled !== false ? 'Activo' : 'Deshabilitado'}
        </StatusBadge>
      ),
    },
    {
      title: 'Permisos',
      key: 'perms',
      width: '20%',
      render: (_, u) => {
        if (Number(u.role) === 3) return <span className="gs-users-perm-chip gs-users-perm-chip--all">Acceso total</span>;
        if (Array.isArray(u.custom_permissions) && u.custom_permissions.length > 0)
          return <span className="gs-users-perm-chip gs-users-perm-chip--custom">{u.custom_permissions.length} personalizados</span>;
        return <span className="gs-users-perm-chip">Permisos del rol</span>;
      },
    },
    {
      key: 'detail',
      width: '5%',
      render: () => <div className="gs-users-aff"><AppIcons.arrow /></div>,
    },
  ];

  const panelProps = panelUser ? {
    user: panelUser,
    onClose: closePanel,
    canChangeRole,
    canManagePermissions,
    onRoleChange: handleRoleChange,
    onEditPermissions: handleEditPermissionsFromPanel,
    updatingId,
  } : null;

  return (
    <>
      {/* Summary strip */}
      <div className="gs-users-summary">
        <div className="gs-users-summary-item">
          <span className="gs-users-summary-value">{totalActive}</span>
          <span className="gs-users-summary-label">Activos</span>
        </div>
        <div className="gs-users-summary-item">
          <span className="gs-users-summary-value">{invLoading ? '—' : totalPending}</span>
          <span className="gs-users-summary-label">Invitaciones pendientes</span>
        </div>
        <div className="gs-users-summary-item">
          <span className="gs-users-summary-value">{totalAdmins}</span>
          <span className="gs-users-summary-label">Administradores</span>
        </div>
      </div>

      {/* Frame: tab bar + contenido */}
      <div className="gs-users-frame">

        {/* Tab bar: tabs izquierda, filtros derecha */}
        <div className="gs-users-tabbar">
          <div className="gs-users-tabs">
            <button
              type="button"
              className={`gs-users-tab${activeTab === 'users' ? ' active' : ''}`}
              onClick={() => setActiveTab('users')}
            >
              Usuarios
            </button>
            <button
              type="button"
              className={`gs-users-tab${activeTab === 'invites' ? ' active' : ''}`}
              onClick={() => setActiveTab('invites')}
            >
              Invitaciones
            </button>
          </div>
          {activeTab === 'users' && (
            <div className="gs-users-filters">
              <Input
                placeholder="Buscar por nombre o email…"
                value={search}
                onChange={e => setSearch(e.target.value)}
                allowClear
                style={{ width: 260, flexShrink: 0 }}
              />
              <Select
                placeholder="Rol"
                value={roleFilter}
                onChange={v => setRoleFilter(v ?? null)}
                allowClear
                options={ROLE_OPTIONS}
                style={{ width: 140, flexShrink: 0 }}
              />
              <Select
                placeholder="Estado"
                value={statusFilter}
                onChange={v => setStatusFilter(v ?? null)}
                allowClear
                options={[
                  { value: 'active', label: 'Activos' },
                  { value: 'disabled', label: 'Deshabilitados' },
                ]}
                style={{ width: 140, flexShrink: 0 }}
              />
            </div>
          )}
          {activeTab === 'invites' && (
            <div className="gs-users-filters">
              <Select
                placeholder="Estado"
                value={invStatusFilter}
                onChange={v => setInvStatusFilter(v ?? null)}
                allowClear
                options={[
                  { value: 'pendiente', label: 'Pendientes' },
                  { value: 'usada', label: 'Usadas' },
                  { value: 'vencida', label: 'Vencidas' },
                  { value: 'cancelada', label: 'Canceladas' },
                ]}
                style={{ width: 160, flexShrink: 0 }}
              />
            </div>
          )}
        </div>

        {activeTab === 'users' ? (
          <>
            {/* Desktop/tablet: table + optional inline panel */}
            <div className="gs-users-layout">
              <div className="gs-users-table-wrap">
                <Table
                  className="gs-ui-data-table"
                  dataSource={filteredUsers}
                  columns={columns}
                  loading={loading}
                  rowKey={rowKey}
                  pagination={filteredUsers.length > 20 ? { position: ['bottomCenter'] } : false}
                  tableLayout="fixed"
                  scroll={{ x: 580 }}
                  rowClassName={record => getId(record) === getId(panelUser) ? 'ant-table-row-selected' : ''}
                  onRow={record => ({
                    onClick: () => {
                      if (getId(record) === getId(panelUser)) {
                        closePanel();
                      } else {
                        selectUser(record);
                      }
                    },
                  })}
                  locale={{
                    emptyText: loading
                      ? ' '
                      : <EmptyState title="No hay usuarios" description="No se encontraron usuarios con los filtros seleccionados." />,
                  }}
                />
              </div>
              {panelUser && !noPanel && panelProps && <UserDetailPanel {...panelProps} />}
            </div>

            {/* Mobile: cards */}
            <div className="gs-users-cards-wrap">
              <div className="gs-users-cards">
                {loading && !users.length && <LoadingState label="Cargando usuarios…" />}
                {!loading && filteredUsers.length === 0 && (
                  <EmptyState title="No hay usuarios" description="No se encontraron usuarios con los filtros seleccionados." />
                )}
                {filteredUsers.map(u => (
                  <button
                    key={rowKey(u)}
                    type="button"
                    className="gs-users-card"
                    onClick={() => selectUser(u)}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                      <Avatar
                        size={40}
                        className={`gs-users-avatar${u.enabled === false ? ' gs-users-avatar--off' : ''}`}
                      >
                        {userInitials(u)}
                      </Avatar>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="gs-users-card-name">{userDisplayName(u)}</div>
                        <div className="gs-users-card-email">{u.email}</div>
                      </div>
                    </div>
                    <div className="gs-users-card-meta">
                      <StatusBadge tone={ROLE_TONE[Number(u.role)] || 'neutral'}>
                        {roleLabel(u.role)}
                      </StatusBadge>
                      <StatusBadge tone={u.enabled !== false ? 'success' : 'neutral'}>
                        {u.enabled !== false ? 'Activo' : 'Deshabilitado'}
                      </StatusBadge>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          </>
        ) : (
          <>
            {/* Desktop/tablet: invitation table */}
            <div className="gs-users-layout">
              <div className="gs-users-table-wrap">
                <Table
                  className="gs-ui-data-table"
                  dataSource={filteredInvitations}
                  rowKey="id"
                  loading={invLoading}
                  pagination={filteredInvitations.length > 20 ? { position: ['bottomCenter'] } : false}
                  tableLayout="fixed"
                  scroll={{ x: 580 }}
                  locale={{
                    emptyText: invLoading
                      ? ' '
                      : <EmptyState title="No hay invitaciones" description="Las invitaciones creadas desde esta empresa aparecerán aquí." />,
                  }}
                  columns={[
                    {
                      title: 'Email',
                      key: 'email',
                      render: (_, inv) => (
                        <span style={{ fontWeight: 500 }}>{inv.email}</span>
                      ),
                    },
                    {
                      title: 'Rol',
                      key: 'role',
                      width: '12%',
                      render: (_, inv) => (
                        <StatusBadge tone={ROLE_BADGE_TONE[Number(inv.role)] || 'neutral'}>
                          {roleLabel(inv.role)}
                        </StatusBadge>
                      ),
                    },
                    {
                      title: 'Creada',
                      key: 'created_at',
                      width: '14%',
                      render: (_, inv) => (
                        <span style={{ color: 'var(--gs-text-secondary)', fontSize: 13 }}>{fmtDate(inv.created_at)}</span>
                      ),
                    },
                    {
                      title: 'Vence',
                      key: 'expires_at',
                      width: '14%',
                      render: (_, inv) => (
                        <span style={{ color: 'var(--gs-text-secondary)', fontSize: 13 }}>{fmtDate(inv.expires_at)}</span>
                      ),
                    },
                    {
                      title: 'Estado',
                      key: 'status',
                      width: '12%',
                      render: (_, inv) => {
                        const st = invStatus(inv);
                        return <StatusBadge tone={INV_STATUS_TONE[st]}>{INV_STATUS_LABEL[st]}</StatusBadge>;
                      },
                    },
                    {
                      title: '',
                      key: 'actions',
                      width: '14%',
                      render: (_, inv) => {
                        if (invStatus(inv) !== 'pendiente') return null;
                        return (
                          <Popconfirm
                            title="¿Cancelar esta invitación?"
                            description="El enlace enviado dejará de funcionar."
                            onConfirm={() => handleCancelInvitation(inv.id)}
                            okText="Cancelar invitación"
                            cancelText="Volver"
                            okButtonProps={{ danger: true }}
                          >
                            <Button
                              type="text" size="small" danger
                              loading={cancellingId === inv.id}
                            >
                              Cancelar
                            </Button>
                          </Popconfirm>
                        );
                      },
                    },
                  ]}
                />
              </div>
            </div>

            {/* Mobile: invitation cards */}
            <div className="gs-users-cards-wrap">
              <div className="gs-users-cards">
                {invLoading && !invitations.length && <LoadingState label="Cargando invitaciones…" />}
                {!invLoading && filteredInvitations.length === 0 && (
                  <EmptyState title="No hay invitaciones" description="Las invitaciones creadas desde esta empresa aparecerán aquí." />
                )}
                {filteredInvitations.map(inv => {
                  const st = invStatus(inv);
                  return (
                    <div key={inv.id} className="gs-users-card" style={{ cursor: 'default' }}>
                      <div className="gs-users-card-name">{inv.email}</div>
                      <div className="gs-users-card-meta">
                        <StatusBadge tone={ROLE_BADGE_TONE[Number(inv.role)] || 'neutral'}>{roleLabel(inv.role)}</StatusBadge>
                        <StatusBadge tone={INV_STATUS_TONE[st]}>{INV_STATUS_LABEL[st]}</StatusBadge>
                        {st === 'pendiente' && (
                          <Popconfirm
                            title="¿Cancelar esta invitación?"
                            description="El enlace enviado dejará de funcionar."
                            onConfirm={() => handleCancelInvitation(inv.id)}
                            okText="Cancelar invitación"
                            cancelText="Volver"
                            okButtonProps={{ danger: true }}
                          >
                            <Button type="text" size="small" danger loading={cancellingId === inv.id}>
                              Cancelar
                            </Button>
                          </Popconfirm>
                        )}
                      </div>
                      <div className="gs-users-card-email">
                        Creada {fmtDate(inv.created_at)} · Vence {fmtDate(inv.expires_at)}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </>
        )}
      </div>

      {/* Detail drawer: tablet (768–1099px) + mobile (<768px) */}
      <Drawer
        open={detailDrawerOpen}
        onClose={closePanel}
        width={isMobile ? '100%' : 380}
        placement="right"
        closable={false}
        destroyOnHidden
        styles={{ body: { padding: 0 } }}
      >
        {panelUser && panelProps && <UserDetailPanel {...panelProps} onClose={closePanel} />}
      </Drawer>

      {/* Permissions drawer (existing, unchanged) */}
      <Drawer
        title={selectedUser ? `Permisos - ${selectedUser.email}` : 'Permisos'}
        open={permissionsDrawerOpen}
        onClose={() => setPermissionsDrawerOpen(false)}
        width={420}
      >
        {selectedPermissions.includes(PERMISSIONS.PLANNING_EXECUTE) && !selectedPermissions.includes(PERMISSIONS.PLANNING_VIEW) && (
          <p role="status">Para ver Planning y Mis tareas, agregá también "Ver planificaciones". Ejecutar tareas asignadas no concede permiso de edición.</p>
        )}
        <p>Por compatibilidad temporal, los permisos de Registros de uso también habilitan las acciones equivalentes en Recetas. Para dar acceso solo a Recetas, seleccioná únicamente permisos de Recetas.</p>
        {Object.entries(PERMISSION_GROUPS).map(([groupName, permissions]) => (
          <div key={groupName} role="group" aria-label={groupName}>
            <Divider orientation="left">{groupName}</Divider>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {permissions.map(permission => (
                <Checkbox
                  key={permission}
                  checked={selectedPermissions.includes(permission)}
                  onChange={e => {
                    const checked = e.target.checked;
                    setSelectedPermissions(prev => checked
                      ? prev.includes(permission) ? prev : [...prev, permission]
                      : prev.filter(p => p !== permission)
                    );
                  }}
                >
                  {PERMISSION_LABELS[permission] || permission}
                </Checkbox>
              ))}
            </div>
          </div>
        ))}
        <div style={{ marginTop: 24 }}>
          <Button type="primary" block loading={savingPermissions} onClick={handleSavePermissions}>
            Guardar permisos
          </Button>
        </div>
      </Drawer>
    </>
  );
};

export default UserTable;
