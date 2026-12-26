export interface CreateStaticOtpBody {
  phoneNo: string;
  otp: string;
  label?: string | null;
  isActive?: boolean;
}

export type CreateStaticOtpInput = CreateStaticOtpBody;

export type UpdateStaticOtpBody = Partial<CreateStaticOtpBody>;

export interface UpdateStaticOtpInput extends UpdateStaticOtpBody {
  id: string;
}
