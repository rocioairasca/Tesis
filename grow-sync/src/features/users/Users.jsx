import React, { useState } from "react";
import { Button, Modal, Form, Input, Select, message, Space } from "antd";
import { UserAddOutlined, CopyOutlined } from '../../components/AppIcons';
import { PageHeader } from "../../components/ui";
import UserTable from "../../components/users/UserTable";
import { inviteUser } from "../../services/authService";
import { PERMISSIONS } from "../../constants/permissions";
import { hasPermission } from "../../utils/permissions";
import { getUserFriendlyError } from "../../utils/userFriendlyErrors";
import { ROLE_OPTIONS as ALL_ROLE_OPTIONS } from '../../constants/roles.mjs';
import './users.css';

const ROLE_OPTIONS = ALL_ROLE_OPTIONS.filter(option => option.value !== 3);

const Users = () => {
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [inviteLink, setInviteLink] = useState(null);
  const [emailSentTo, setEmailSentTo] = useState(null);
  const [invRefreshKey, setInvRefreshKey] = useState(0);
  const [form] = Form.useForm();
  const currentUser = JSON.parse(localStorage.getItem("user") || "null");
  const canInvite = hasPermission(currentUser, PERMISSIONS.USERS_INVITE);
  const inviteRoleOptions = Number.isInteger(currentUser?.role)
    ? ROLE_OPTIONS.filter(option => option.value <= currentUser.role) : [];

  const handleInvite = async (values) => {
    try {
      setLoading(true);
      const response = await inviteUser(values);
      if (response.email?.sent) {
        setEmailSentTo(values.email);
      } else {
        setInviteLink(response.inviteLink);
      }
      setInvRefreshKey(k => k + 1);
      message.success("Invitación creada exitosamente");
      form.resetFields();
    } catch (error) {
      console.error("Error creating invitation:", error);
      message.error(getUserFriendlyError(error, "No se pudo crear la invitación."));
    } finally {
      setLoading(false);
    }
  };

  const handleCopyLink = () => {
    if (inviteLink) {
      navigator.clipboard.writeText(inviteLink).catch(() => {});
      message.success("Enlace copiado al portapapeles");
    }
  };

  const handleCloseModal = () => {
    setIsModalOpen(false);
    setInviteLink(null);
    setEmailSentTo(null);
    form.resetFields();
  };

  return (
    <div className="gs-users" style={{ padding: "24px 32px" }}>
      <PageHeader
        title="Usuarios"
        description="Administrá quién puede acceder a la empresa y qué puede hacer."
        primaryAction={canInvite ? {
          label: 'Invitar usuario',
          icon: <UserAddOutlined />,
          onClick: () => setIsModalOpen(true),
        } : undefined}
      />

      <UserTable invitationsRefreshKey={invRefreshKey} />

      <Modal
        title="Invitar nuevo usuario"
        open={isModalOpen}
        onCancel={handleCloseModal}
        footer={null}
        destroyOnHidden
      >
        {emailSentTo ? (
          <div>
            <p style={{ marginBottom: 8 }}>
              Se envió una invitación por email a <strong>{emailSentTo}</strong>.
            </p>
            <p className="gs-ui-helper" style={{ marginBottom: 16 }}>
              El enlace incluido en el email expira en 7 días.
            </p>
            <Button onClick={handleCloseModal}>Cerrar</Button>
          </div>
        ) : !inviteLink ? (
          <Form form={form} layout="vertical" onFinish={handleInvite}>
            <Form.Item
              name="email"
              label="Email"
              rules={[
                { required: true, message: "Por favor ingresá el email" },
                { type: "email", message: "Email no válido" },
              ]}
            >
              <Input placeholder="usuario@ejemplo.com" />
            </Form.Item>
            <Form.Item
              name="role"
              label="Rol"
              rules={[{ required: true, message: "Por favor seleccioná un rol" }]}
              initialValue={0}
            >
              <Select options={inviteRoleOptions} />
            </Form.Item>
            <Form.Item>
              <Button type="primary" htmlType="submit" loading={loading} block>
                Generar invitación
              </Button>
            </Form.Item>
          </Form>
        ) : (
          <div>
            <p style={{ marginBottom: 8, fontWeight: 500 }}>Enlace de invitación generado:</p>
            <Input.TextArea value={inviteLink} readOnly rows={3} style={{ marginBottom: 16 }} />
            <Space>
              <Button type="primary" icon={<CopyOutlined />} onClick={handleCopyLink}>
                Copiar enlace
              </Button>
              <Button onClick={handleCloseModal}>Cerrar</Button>
            </Space>
            <p className="gs-ui-helper" style={{ marginTop: 12 }}>
              El email no pudo enviarse. Compartí este enlace manualmente. Expira en 7 días.
            </p>
          </div>
        )}
      </Modal>
    </div>
  );
};

export default Users;
