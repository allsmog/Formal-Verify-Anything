# Agent-written models

`fva_write_model` writes definitions-only Lean models here, as
`FormalVerify/Models/<Name>.lean`. Proof tasks import them as
`FormalVerify.Models.<Name>`. Git ignores the `.lean` files, because they belong
to the project under verification. `fva_verify` with `exportDir` copies each
model next to its proof and receipt in that project.
