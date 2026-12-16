// A throwaway self-signed certificate for 127.0.0.1 and its key, generated only for tests that need a server whose certificate cannot be verified.
// It protects nothing and is trusted by nothing.

export const selfSigned = {
  key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg3Geb9XFqtqFsZTNy
i8jicQZ4l2yV6Yew+14tBscKACehRANCAASc+TJy2+1IFhabpqx8rGVoJgn5uZtd
Or7lTVqp+34zDW7G+dYI/RgfpxMWKIvzVqnSv7JBA6H672mnd87ZmbLn
-----END PRIVATE KEY-----
`,
  cert: `-----BEGIN CERTIFICATE-----
MIIBcDCCARWgAwIBAgIUSdt/J9HVj6LZojnK3h2Lcjh3SbQwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJMTI3LjAuMC4xMCAXDTI2MTIxNjA3NTEwM1oYDzIxMjYxMTIy
MDc1MTAzWjAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAASc+TJy2+1IFhabpqx8rGVoJgn5uZtdOr7lTVqp+34zDW7G+dYI/Rgf
pxMWKIvzVqnSv7JBA6H672mnd87ZmbLno0MwQTAdBgNVHQ4EFgQUD3Cec5Lb05Wg
m23UwVO7pkHan10wDwYDVR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMAoG
CCqGSM49BAMCA0kAMEYCIQDYA+pS/yt9tg2Hat3hmMDzdSBKZ6okmhCdHFFNxZee
1QIhAN9u03JfeiILb2B6oScfCCGi5VKDHNqyWqIE+3QwbSZj
-----END CERTIFICATE-----
`
};
