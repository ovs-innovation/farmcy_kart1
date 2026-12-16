const bcrypt = require("bcryptjs");
const dayjs = require("dayjs");
const utc = require("dayjs/plugin/utc");
dayjs.extend(utc);
const jwt = require("jsonwebtoken");
const {
  signInToken,
  tokenForVerify,
  handleEncryptData,
} = require("../config/auth");
const { mergeAccessList } = require("../config/adminAccessList");
const { sendEmail } = require("../lib/email-sender/sender");
const Admin = require("../models/Admin");
const Setting = require("../models/Setting");
const { simpleResetPasswordEmail } = require("../lib/email-sender/simple-templates");
const {
  addStaffEmailBody,
} = require("../lib/email-sender/templates/add-staff");

const registerAdmin = async (req, res) => {
  try {
    const isAdded = await Admin.findOne({ email: req.body.email });
    if (isAdded) {
      return res.status(403).send({
        message: "This Email already Added!",
      });
    } else {
      const newStaff = new Admin({
        name: req.body.name,
        email: req.body.email,
        role: req.body.role,
        password: bcrypt.hashSync(req.body.password),
      });
      const staff = await newStaff.save();
      const token = signInToken(staff);
      res.send({
        token,
        _id: staff._id,
        name: staff.name,
        email: staff.email,
        role: staff.role,
        joiningData: Date.now(),
      });
    }
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

const loginAdmin = async (req, res) => {
  try {
    const email = typeof req.body?.email === "string" ? req.body.email.trim() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";

    if (!email || !password) {
      return res.status(401).send({
        message: "Invalid Email or password!",
      });
    }

    const admin = await Admin.findOne({ email });

    if (admin && admin.password && bcrypt.compareSync(password, admin.password)) {
      if (admin?.status === "Inactive") {
        return res.status(403).send({
          message:
            "Sorry, you don't have the access right now, please contact with Super Admin.",
        });
      }
      const token = signInToken(admin);

      const effectiveAccess = mergeAccessList(admin.role, admin?.access_list);
      const { data, iv } = handleEncryptData([...effectiveAccess, admin.role]);
      res.send({
        token,
        _id: admin._id,
        name: admin.name,
        phone: admin.phone,
        email: admin.email,
        image: admin.image,
        iv,
        data,
      });
    } else {
      res.status(401).send({
        message: "Invalid Email or password!",
      });
    }
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

const forgetPassword = async (req, res) => {
  const targetEmail = typeof req.body?.verifyEmail === "string" ? req.body.verifyEmail.trim() : "";
  if (!targetEmail) {
    return res.status(400).send({
      message: "Please enter a valid admin email address.",
    });
  }
  const isAdded = await Admin.findOne({ email: targetEmail });
  if (!isAdded) {
    return res.status(404).send({
      message: "Admin/Staff Not found with this email!",
    });
  } else {
    const token = tokenForVerify(isAdded);
    const globalSetting = await Setting.findOne({ name: "globalSetting" });

    const option = {
      name: isAdded.name,
      email: targetEmail,
      contact_email: globalSetting?.setting?.email || "support@Farmacykart.com",
      token: token,
      shop_name: globalSetting?.setting?.shop_name || "Farmacykart",
      isAdmin: true,
    };

    const { html, text } = simpleResetPasswordEmail({
      ...option,
      email: targetEmail,
    });
    const body = {
      to: `${targetEmail}`,
      subject: "Farmacykart admin password reset",
      html,
      text,
      emailType: "admin-password-reset",
    };
    const message = "Please check your email to reset password!";
    try {
      await sendEmail(body);
      res.send({ message });
    } catch (emailErr) {
      console.error("Email send failed:", emailErr.message || emailErr);
      res.status(500).send({
        message: "Failed to send password reset email. Check server email/SMTP settings.",
      });
    }
  }
};

const changePassword = async (req, res) => {
  try {
    const adminId = req.admin?._id || req.user?._id;
    const { currentPassword, newPassword } = req.body || {};

    if (!currentPassword || typeof currentPassword !== "string") {
      return res.status(400).send({ message: "Current password is required." });
    }
    if (!newPassword || typeof newPassword !== "string" || newPassword.length < 8) {
      return res.status(400).send({
        message: "New password must be at least 8 characters.",
      });
    }

    const admin = await Admin.findById(adminId);
    if (!admin) {
      return res.status(404).send({ message: "Admin account not found." });
    }

    if (!admin.password || !bcrypt.compareSync(currentPassword, admin.password)) {
      return res.status(401).send({ message: "Current password is incorrect." });
    }

    admin.password = bcrypt.hashSync(newPassword);
    await admin.save();

    return res.send({ message: "Admin password updated successfully!" });
  } catch (err) {
    return res.status(500).send({ message: err.message });
  }
};

const resetPassword = async (req, res) => {
  try {
    const token = req.body?.token;
    const newPassword = req.body?.newPassword;
    if (!token || typeof token !== "string") {
      return res.status(400).send({ message: "Reset token is required!" });
    }
    if (!newPassword || typeof newPassword !== "string" || newPassword.length < 6) {
      return res.status(400).send({ message: "Password must be at least 6 characters." });
    }

    let decoded;
    try {
      decoded = jwt.verify(
        token,
        process.env.JWT_SECRET_FOR_VERIFY || "fallback_jwt_verify_secret"
      );
    } catch (_) {
      return res.status(401).send({
        message: "Token expired, please try again!",
      });
    }

    const staff = await Admin.findOne({ email: decoded?.email });
    if (!staff) {
      return res.status(404).send({
        message: "Admin/Staff Not found!",
      });
    }

    staff.password = bcrypt.hashSync(newPassword);
    await staff.save();
    return res.send({
      message: "Your password change successful, you can login now!",
    });
  } catch (err) {
    return res.status(500).send({
      message: err.message,
    });
  }
};

const addStaff = async (req, res) => {
  // console.log("add staf....", req.body.staffData);
  try {
    const isAdded = await Admin.findOne({ email: req.body.email });
    if (isAdded) {
      return res.status(500).send({
        message: "This Email already Added!",
      });
    } else {
      const newStaff = new Admin({
        name: { ...req.body.name },
        email: req.body.email,
        password: bcrypt.hashSync(req.body.password),
        phone: req.body.phone,
        joiningDate: req.body.joiningDate,
        role: req.body.role,
        image: req.body.image,
        access_list: req.body.access_list,
      });
      await newStaff.save();

      const globalSetting = await Setting.findOne({ name: "globalSetting" });
      const option = {
        name: req.body.name,
        email: req.body.email,
        contact_email: globalSetting?.setting?.email || "support@Farmacykart.com",
        password: req.body.password,
        shop_name: globalSetting?.setting?.shop_name || "Farmacykart",
      };

      const staffHtml = addStaffEmailBody(option);
      const body = {
        to: `${req.body.email}`,
        subject: "Your Farmacykart staff account",
        html: staffHtml,
        text: `Hello,\n\nYour ${option.shop_name} staff account is ready.\nEmail: ${option.email}\n\nLogin at the admin panel.\n\n— ${option.shop_name}`,
        emailType: "staff-welcome",
      };

      try {
        await sendEmail(body);
        res.send({ message: "Staff Added Successfully!" });
      } catch (emailErr) {
        console.error("Email send failed (non-blocking):", emailErr.message || emailErr);
        res.status(200).send({ message: "Staff Added Successfully!", emailError: emailErr.message || String(emailErr) });
      }
    }
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
    // console.log("error", err);
  }
};

const getAllStaff = async (req, res) => {
  try {
    const { searchText, role } = req.query;
    let query = {};

    if (role && role !== "All") {
      query.role = role;
    }

    if (searchText) {
      query.$or = [
        { "name.en": { $regex: searchText, $options: "i" } },
        { "name.default": { $regex: searchText, $options: "i" } },
        { email: { $regex: searchText, $options: "i" } },
        { phone: { $regex: searchText, $options: "i" } },
      ];
    }

    const admins = await Admin.find(query).select("-password").sort({ createdAt: -1 });
    res.send(admins);
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

const getStaffById = async (req, res) => {
  try {
    const admin = await Admin.findById(req.params.id).select("-password");
    res.send(admin);
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

const updateStaff = async (req, res) => {
  try {
    const callerRole = req.admin?.role || req.user?.role;
    const canManageStaffRoles = callerRole === "Super Admin" || callerRole === "Admin";
    const isSelfUpdate = String(req.user?._id) === String(req.params.id);

    if (!isSelfUpdate && !canManageStaffRoles) {
      return res.status(403).send({
        message: "Only Admin or Super Admin can modify other staff accounts.",
      });
    }

    const admin = await Admin.findOne({ _id: req.params.id });

    if (admin) {
      if (req.body.name !== undefined) {
        admin.name = { ...admin.name, ...req.body.name };
      }
      if (req.body.email !== undefined) admin.email = req.body.email;
      if (req.body.phone !== undefined) admin.phone = req.body.phone;
      if (req.body.image !== undefined) admin.image = req.body.image;

      if (canManageStaffRoles) {
        if (req.body.role !== undefined) admin.role = req.body.role;
        if (req.body.access_list !== undefined) admin.access_list = req.body.access_list;
        if (req.body.joiningDate !== undefined) admin.joiningData = req.body.joiningDate;
      }

      const updatedAdmin = await admin.save();
      const token = signInToken(updatedAdmin);

      const effectiveAccess = mergeAccessList(updatedAdmin.role, updatedAdmin?.access_list);
      const { data, iv } = handleEncryptData([
        ...effectiveAccess,
        updatedAdmin.role,
      ]);
      res.send({
        token,
        _id: updatedAdmin._id,
        name: updatedAdmin.name,
        email: updatedAdmin.email,
        image: updatedAdmin.image,
        data,
        iv,
      });
    } else {
      res.status(404).send({
        message: "This Staff not found!",
      });
    }
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

const deleteStaff = (req, res) => {
  Admin.deleteOne({ _id: req.params.id }, (err) => {
    if (err) {
      res.status(500).send({
        message: err.message,
      });
    } else {
      res.status(200).send({
        message: "Admin Deleted Successfully!",
      });
    }
  });
};

const updatedStatus = async (req, res) => {
  try {
    const newStatus = req.body.status;

    await Admin.updateOne(
      { _id: req.params.id },
      {
        $set: {
          status: newStatus,
        },
      }
    );
    res.send({
      message: `Staff ${newStatus} Successfully!`,
    });
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

const updateFcmToken = async (req, res) => {
  try {
    const { fcmToken } = req.body;
    await Admin.findByIdAndUpdate(req.params.id, { $set: { fcmToken } });
    res.status(200).send({
      message: "FCM Token updated successfully!",
    });
  } catch (err) {
    res.status(500).send({
      message: err.message,
    });
  }
};

module.exports = {
  registerAdmin,
  loginAdmin,
  forgetPassword,
  resetPassword,
  changePassword,
  addStaff,
  getAllStaff,
  getStaffById,
  updateStaff,
  deleteStaff,
  updatedStatus,
  updateFcmToken,
};
