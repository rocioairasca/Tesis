import React, { useMemo } from "react";
import { Layout, Menu, Button, Avatar } from "antd";
import { tokens } from '../theme/tokens';
import { AppIcons, DollarOutlined } from '../components/AppIcons';
const { planning: CalendarOutlined, vehicle: CarOutlined, users: UserOutlined, home: DashboardOutlined, harvest: HarvestOutlined, cloud: CloudOutlined, inventory: AppstoreOutlined, lots: EnvironmentOutlined, usage: FormOutlined, collapse: ArrowLeftOutlined } = AppIcons;
import { Link, useLocation } from "react-router-dom";

import { PERMISSIONS } from "../constants/permissions";
import { hasPermission } from "../utils/permissions";
import { userDisplayName, userInitials } from "../utils/userDisplay.mjs";

const { Sider } = Layout;

const Sidebar = ({ collapsed, onCollapse }) => {
  const location = useLocation();

  const currentUser = useMemo(() => {
    return JSON.parse(localStorage.getItem("user") || "null");
  }, []);

  const allItems = [
    { key: 'economy', icon: <DollarOutlined />, label: <Link to="/economy">Economía</Link>, show: hasPermission(currentUser, PERMISSIONS.HARVEST_VIEW) },
    {key:"remitos",icon:<FormOutlined />,label:<Link to="/remitos">Remitos</Link>,
      show:hasPermission(currentUser,PERMISSIONS.RECEIPTS_CAPTURE)||hasPermission(currentUser,PERMISSIONS.RECEIPTS_REVIEW)},
    {
      key: "dashboard",
      icon: <DashboardOutlined />,
      label: <Link to="/dashboard">Dashboard</Link>,
      show: true,
    },
    {
      key: "planning",
      icon: <CalendarOutlined />,
      label: <Link to="/planificaciones">Planificaciones</Link>,
      show: hasPermission(currentUser, PERMISSIONS.PLANNING_VIEW),
    },
    {
      key: "harvest",
      icon: <HarvestOutlined />,
      label: <Link to="/harvest">Cosechas</Link>,
      show: hasPermission(currentUser, PERMISSIONS.HARVEST_VIEW),
    },
    {
      key: "registro-lluvias",
      icon: <CloudOutlined />,
      label: <Link to="/registro-lluvias">Registro de lluvias</Link>,
      show: hasPermission(currentUser, PERMISSIONS.RAIN_RECORDS_VIEW),
    },
    {
      key: "usage",
      icon: <FormOutlined />,
      label: <Link to="/usage">Recetas</Link>,
      show: hasPermission(currentUser, PERMISSIONS.RECIPES_VIEW),
    },
    {
      key: "inventario",
      title: "Inventario",
      icon: <AppstoreOutlined />,
      label: <Link to="/inventario">Inventario</Link>,
      show: hasPermission(currentUser, PERMISSIONS.INVENTORY_VIEW),
    },
    {
      key: "lotes",
      icon: <EnvironmentOutlined />,
      label: <Link to="/lotes">Lotes</Link>,
      show: hasPermission(currentUser, PERMISSIONS.LOTS_VIEW),
    },
    {
      key: "vehiculos",
      icon: <CarOutlined />,
      label: <Link to="/vehiculos">Vehículos</Link>,
      show: hasPermission(currentUser, PERMISSIONS.VEHICLES_VIEW),
    },
    {
      key: "usuarios",
      icon: <UserOutlined />,
      label: <Link to="/usuarios">Usuarios</Link>,
      show: hasPermission(currentUser, PERMISSIONS.USERS_VIEW),
    },
  ];

  // Navigation is grouped by what the person is doing (same destinations and permissions as before).
  const GROUPS = [
    { key: "g-inicio", label: "Inicio", keys: ["dashboard"] },
    { key: "g-operacion", label: "Operación", keys: ["planning", "harvest", "economy", "usage", "registro-lluvias"] },
    { key: "g-campo", label: "Campo", keys: ["lotes", "vehiculos"] },
    { key: "g-insumos", label: "Insumos", keys: ["inventario", "remitos"] },
    { key: "g-admin", label: "Administración", keys: ["usuarios"] },
  ];
  const visible = new Map(allItems.filter((item) => item.show).map(({ show, ...item }) => [item.key, { ...item, title: item.label.props.children }]));
  const menuItems = GROUPS
    .map((group) => ({ type: "group", key: group.key, label: group.label, children: group.keys.map((key) => visible.get(key)).filter(Boolean) }))
    .filter((group) => group.children.length);
  const ROLE_LABELS = { 0: "Empleado", 1: "Supervisor", 2: "Dueño de campo", 3: "Administrador" };
  const routeKey = location.pathname.startsWith('/planificaciones') ? 'planning'
    : location.pathname.startsWith('/productos-') ? 'inventario'
    : location.pathname.startsWith('/usages-') ? 'usage'
    : location.pathname.startsWith('/lotes') ? 'lotes'
    : location.pathname.startsWith('/vehiculos') ? 'vehiculos'
    : location.pathname.startsWith('/harvest') ? 'harvest'
    : location.pathname.split('/')[1];

  return (
    <Sider
      className="grow-sidebar"
      breakpoint="md"
      collapsible
      width={tokens.sidebar.expanded}
      collapsedWidth={tokens.sidebar.collapsed}
      trigger={null}
      collapsed={collapsed}
      onCollapse={onCollapse}
    >
      <div className="gs-sidebar-brand">
        <img src="/LogoGrande.png" alt={collapsed ? 'GrowSync' : ''} />
        {!collapsed && <div className="gs-sidebar-wordmark">GrowSync</div>}
        <Button type="text" className="gs-sidebar-toggle"
          aria-label={collapsed ? 'Expandir menú' : 'Colapsar menú'}
          aria-expanded={!collapsed}
          title={collapsed ? 'Expandir menú' : 'Colapsar menú'}
          onClick={() => onCollapse(!collapsed)}
          icon={<ArrowLeftOutlined style={{ transform: collapsed ? 'rotate(180deg)' : undefined }} />} />
      </div>

      <nav aria-label="Navegación principal"><Menu
        theme="dark"
        mode="inline"
        inlineCollapsed={collapsed}
        selectedKeys={[routeKey || "dashboard"]}
        items={menuItems}
      /></nav>
      <div className="gs-sidebar-user" title={userDisplayName(currentUser)}>
        <Avatar size={36}>{userInitials(currentUser) || "U"}</Avatar>
        {!collapsed && <div><strong>{userDisplayName(currentUser)}</strong><span>{ROLE_LABELS[Number(currentUser?.role)] || ""}</span></div>}
      </div>
    </Sider>
  );
};

export default Sidebar;
