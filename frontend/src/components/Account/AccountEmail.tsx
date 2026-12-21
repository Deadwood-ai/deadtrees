import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button, Form, Input, Modal, Typography } from "antd";

import { useAuth } from "../../hooks/useAuthProvider";
import { supabase } from "../../hooks/useSupabase";

async function requestEmailChange(email: string) {
  const { error } = await supabase.auth.updateUser(
    { email },
    { emailRedirectTo: window.location.origin + "/email-change" },
  );
  if (!error) return;

  if (error.status === 429) {
    throw new Error("Too many requests. Please try again later.");
  }
  if (error.code === "email_exists" || error.code === "user_already_exists") {
    throw new Error("That address is unavailable. Try a different one.");
  }
  throw new Error("We couldn't send the confirmation emails. Please try again.");
}

export default function AccountEmail() {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const change = useMutation({
    mutationFn: requestEmailChange,
    onSuccess: () => setOpen(false),
  });

  if (!user?.email) return null;

  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-2">
        <Typography.Text className="break-all text-sm md:text-base" type="secondary">
          {user.email}
        </Typography.Text>
        <Button
          className="!px-0"
          type="link"
          size="small"
          onClick={() => {
            change.reset();
            setOpen(true);
          }}
        >
          Change email
        </Button>
      </div>
      {user.new_email && (
        <p role="status" className="mb-0 mt-2 max-w-md text-sm text-slate-600">
          Check both inboxes. Open the links sent to your current address and{" "}
          <strong className="break-all">{user.new_email}</strong> to finish the change.
        </p>
      )}
      <Modal
        title="Change email"
        open={open}
        destroyOnHidden
        onCancel={() => setOpen(false)}
        closable={!change.isPending}
        maskClosable={!change.isPending}
        keyboard={!change.isPending}
        cancelButtonProps={{ disabled: change.isPending }}
        okText="Send confirmation links"
        okButtonProps={{ form: "change-email", htmlType: "submit" }}
        confirmLoading={change.isPending}
      >
        <p className="mb-5 text-slate-600">
          We’ll send a link to <strong className="break-all">{user.email}</strong> and
          another to your new address. Keep signing in with your current address
          until you’ve confirmed both.
        </p>
        <Form
          id="change-email"
          layout="vertical"
          requiredMark={false}
          disabled={change.isPending}
          initialValues={{ email: user.new_email }}
          onFinish={({ email }: { email: string }) => change.mutate(email)}
          onValuesChange={() => change.reset()}
        >
          <Form.Item
            name="email"
            label="New email address"
            normalize={(value: string) => value.trim()}
            rules={[
              { required: true, type: "email", message: "Enter a valid email address." },
              {
                validator: (_, value: string) =>
                  value?.toLowerCase() === user.email?.toLowerCase()
                    ? Promise.reject(new Error("Enter a different email address."))
                    : Promise.resolve(),
              },
            ]}
          >
            <Input autoComplete="email" inputMode="email" />
          </Form.Item>
          {change.error && (
            <p role="alert" className="text-red-700">{change.error.message}</p>
          )}
        </Form>
      </Modal>
    </div>
  );
}
