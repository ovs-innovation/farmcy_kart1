import React, { useState } from "react";
import { Button, Input } from "@windmill/react-ui";
import { useForm } from "react-hook-form";
import { useHistory } from "react-router-dom";
import { FiEye, FiEyeOff, FiLock } from "react-icons/fi";

import PageTitle from "@/components/common/PageTitle";
import LabelArea from "@/components/form/selectOption/LabelArea";
import Error from "@/components/form/others/Error";
import AnimatedContent from "@/components/common/AnimatedContent";
import AdminServices from "@/services/AdminServices";
import { notifyError, notifySuccess } from "@/utils/toast";

const ChangePassword = () => {
  const history = useHistory();
  const [loading, setLoading] = useState(false);
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);

  const {
    register,
    handleSubmit,
    watch,
    reset,
    formState: { errors },
  } = useForm();

  const newPasswordValue = watch("newPassword");

  const onSubmit = async ({ currentPassword, newPassword }) => {
    setLoading(true);
    try {
      const res = await AdminServices.changePassword({
        currentPassword,
        newPassword,
      });
      notifySuccess(res?.message || "Password updated successfully!");
      reset();
      history.push("/dashboard");
    } catch (err) {
      notifyError(err?.response?.data?.message || err?.message || "Failed to update password.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <PageTitle>Change Password</PageTitle>
      <AnimatedContent>
        <div className="container p-6 mx-auto bg-white dark:bg-gray-800 dark:text-gray-200 rounded-lg max-w-3xl">
          <div className="flex items-center gap-2 px-6 pt-4 pb-2 border-b border-gray-100 dark:border-gray-700">
            <FiLock className="w-5 h-5 text-store-500" />
            <h2 className="text-base font-semibold text-gray-700 dark:text-gray-200">
              Update Admin Password
            </h2>
          </div>

          <form onSubmit={handleSubmit(onSubmit)}>
            <div className="p-6 space-y-6">
              <div className="grid grid-cols-6 gap-3 md:gap-5 xl:gap-6 lg:gap-6 items-start">
                <LabelArea label="Current Password" />
                <div className="col-span-8 sm:col-span-4 relative">
                  <Input
                    type={showCurrent ? "text" : "password"}
                    placeholder="Enter current password"
                    autoComplete="current-password"
                    className="border h-12 text-sm focus:outline-none block w-full bg-gray-100 dark:bg-white border-transparent focus:bg-white pr-10"
                    {...register("currentPassword", {
                      required: "Current password is required",
                    })}
                  />
                  <button
                    type="button"
                    onClick={() => setShowCurrent((v) => !v)}
                    className="absolute right-3 top-3.5 text-gray-500 hover:text-gray-700"
                    aria-label="Toggle current password visibility"
                  >
                    {showCurrent ? <FiEyeOff className="w-4 h-4" /> : <FiEye className="w-4 h-4" />}
                  </button>
                  <Error errorName={errors.currentPassword} />
                </div>
              </div>

              <div className="grid grid-cols-6 gap-3 md:gap-5 xl:gap-6 lg:gap-6 items-start">
                <LabelArea label="New Password" />
                <div className="col-span-8 sm:col-span-4 relative">
                  <Input
                    type={showNew ? "text" : "password"}
                    placeholder="Enter new password (min 8 characters)"
                    autoComplete="new-password"
                    className="border h-12 text-sm focus:outline-none block w-full bg-gray-100 dark:bg-white border-transparent focus:bg-white pr-10"
                    {...register("newPassword", {
                      required: "New password is required",
                      minLength: {
                        value: 8,
                        message: "Password must be at least 8 characters",
                      },
                    })}
                  />
                  <button
                    type="button"
                    onClick={() => setShowNew((v) => !v)}
                    className="absolute right-3 top-3.5 text-gray-500 hover:text-gray-700"
                    aria-label="Toggle new password visibility"
                  >
                    {showNew ? <FiEyeOff className="w-4 h-4" /> : <FiEye className="w-4 h-4" />}
                  </button>
                  <Error errorName={errors.newPassword} />
                </div>
              </div>

              <div className="grid grid-cols-6 gap-3 md:gap-5 xl:gap-6 lg:gap-6 items-start">
                <LabelArea label="Confirm Password" />
                <div className="col-span-8 sm:col-span-4 relative">
                  <Input
                    type={showConfirm ? "text" : "password"}
                    placeholder="Confirm new password"
                    autoComplete="new-password"
                    className="border h-12 text-sm focus:outline-none block w-full bg-gray-100 dark:bg-white border-transparent focus:bg-white pr-10"
                    {...register("confirmPassword", {
                      required: "Please confirm your new password",
                      validate: (val) =>
                        val === newPasswordValue || "Passwords do not match",
                    })}
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirm((v) => !v)}
                    className="absolute right-3 top-3.5 text-gray-500 hover:text-gray-700"
                    aria-label="Toggle confirm password visibility"
                  >
                    {showConfirm ? <FiEyeOff className="w-4 h-4" /> : <FiEye className="w-4 h-4" />}
                  </button>
                  <Error errorName={errors.confirmPassword} />
                </div>
              </div>
            </div>

            <div className="flex justify-end pr-6 pb-6">
              <Button disabled={loading} type="submit" className="h-12 px-6">
                {loading ? "Updating..." : "Update Password"}
              </Button>
            </div>
          </form>
        </div>
      </AnimatedContent>
    </>
  );
};

export default ChangePassword;
