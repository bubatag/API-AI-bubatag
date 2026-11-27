
const mongoose = require('mongoose');

const coleiraService = require('../services/coleiraService');
const bubalinoService = require('../services/bubalinoService');
const sincronizacaoService = require('../services/sincronizacaoService');

// Monta a resposta padronizada para operações já concluídas.
function respostaOperacaoConcluida(operacao, operationId, entidade, acao) {
  return {
    sucesso: true,
    mensagem: 'Operação já sincronizada anteriormente.',
    operationId,
    entidade,
    acao,
    serverId: operacao.resultado?.serverId || null,
    resultado: operacao.resultado?.resultado || null
  };
}

class SincronizacaoController {
  async sincronizar(req, res, next) {
    const usuarioId = req.usuario.id || req.usuario._id;

    let operacaoAdquirida = false;
    let session = null;

    try {
      const { operationId, entidade, acao, dados } = req.body;

      // 1. Validar os dados recebidos.
      if (
        !operationId ||
        typeof operationId !== 'string' ||
        !operationId.trim() ||
        !entidade ||
        !acao ||
        !dados ||
        typeof dados !== 'object' ||
        Array.isArray(dados)
      ) {
        return res.status(400).json({
          sucesso: false,
          mensagem: 'Dados da operação incompletos ou inválidos.'
        });
      }

      if (!['coleira', 'bubalino'].includes(entidade)) {
        return res.status(400).json({
          sucesso: false,
          mensagem: 'Entidade inválida.'
        });
      }

      if (acao !== 'cadastrar') {
        return res.status(400).json({
          sucesso: false,
          mensagem: 'Ação de sincronização não suportada.'
        });
      }

      const idOperacao = operationId.trim();

      // 2. Consultar se a operação já existe.
      let operacao = await sincronizacaoService.buscar(
        usuarioId,
        idOperacao
      );

      // Impedir reutilização do mesmo operationId
      // para outra entidade ou ação.
      if (
        operacao &&
        (operacao.entidade !== entidade || operacao.acao !== acao)
      ) {
        return res.status(409).json({
          sucesso: false,
          mensagem: 'O identificador da operação já foi utilizado com outros dados.'
        });
      }

      // 3. Se já foi concluída, devolver o resultado anterior.
      if (operacao?.status === 'concluida') {
        return res.status(200).json(
          respostaOperacaoConcluida(
            operacao,
            idOperacao,
            entidade,
            acao
          )
        );
      }

      // 4. Registrar uma nova operação, se ela ainda não existir.
      if (!operacao) {
        try {
          operacao = await sincronizacaoService.registrar({
            usuarioId,
            operationId: idOperacao,
            entidade,
            acao
          });

          // Esta requisição criou a operação e pode processá-la.
          operacaoAdquirida = true;

        } catch (erroRegistro) {
          // Outra requisição pode ter registrado a mesma operação.
          if (erroRegistro.code !== 11000) {
            throw erroRegistro;
          }

          operacao = await sincronizacaoService.buscar(
            usuarioId,
            idOperacao
          );

          if (!operacao) {
            throw erroRegistro;
          }

          if (
            operacao.entidade !== entidade ||
            operacao.acao !== acao
          ) {
            return res.status(409).json({
              sucesso: false,
              mensagem: 'O identificador da operação já foi utilizado com outros dados.'
            });
          }

          if (operacao.status === 'concluida') {
            return res.status(200).json(
              respostaOperacaoConcluida(
                operacao,
                idOperacao,
                entidade,
                acao
              )
            );
          }
        }
      }

      // 5. Se a operação já existia, tentar assumir seu processamento.
      // O serviço permite retomar operações com falha ou abandonadas
      // há pelo menos cinco minutos.
      if (!operacaoAdquirida) {
        operacao = await sincronizacaoService.retomar(
          usuarioId,
          idOperacao
        );

        if (!operacao) {
          const operacaoAtualizada = await sincronizacaoService.buscar(
            usuarioId,
            idOperacao
          );

          if (operacaoAtualizada?.status === 'concluida') {
            return res.status(200).json(
              respostaOperacaoConcluida(
                operacaoAtualizada,
                idOperacao,
                entidade,
                acao
              )
            );
          }

          return res.status(409).json({
            sucesso: false,
            mensagem: 'Esta operação já está sendo processada ou não pode ser retomada.',
            operationId: idOperacao,
            status: operacaoAtualizada?.status || 'desconhecido'
          });
        }

        operacaoAdquirida = true;
      }

      const dadosComOperationId = {
        ...dados,
        operationId: idOperacao
      };

      // 6. Iniciar a transação MongoDB.
      session = await mongoose.startSession();

      let respostaFinal = null;

      await session.withTransaction(async () => {
        let registro;
        let resultado;

        // 7. Executar o cadastro dentro da transação.
        if (entidade === 'coleira') {
          registro = await coleiraService.cadastrarParaUsuario(
            usuarioId,
            dadosComOperationId,
            session
          );

          resultado = registro.toObject
            ? registro.toObject()
            : registro;

        } else {
          const cadastro = await bubalinoService.cadastrar(
            usuarioId,
            dadosComOperationId,
            session
          );

          registro = cadastro.bubalino;

          resultado = {
            bubalino: registro.toObject
              ? registro.toObject()
              : registro,

            coleira: cadastro.coleira
              ? (
                  cadastro.coleira.toObject
                    ? cadastro.coleira.toObject()
                    : cadastro.coleira
                )
              : null
          };
        }

        // 8. Garantir que o cadastro gerou um identificador.
        const serverId = registro?._id
          ? String(registro._id)
          : null;

        if (!serverId) {
          throw new Error(
            'O cadastro foi executado, mas não retornou um serverId válido.'
          );
        }

        // 9. Concluir a operação na mesma transação do cadastro.
        await sincronizacaoService.concluir(
          usuarioId,
          idOperacao,
          {
            serverId,
            resultado
          },
          session
        );

        respostaFinal = {
          sucesso: true,
          mensagem: 'Operação sincronizada com sucesso.',
          operationId: idOperacao,
          entidade,
          acao,
          serverId,
          resultado
        };
      });

      // A resposta só é enviada depois que a transação for confirmada.
      return res.status(200).json(respostaFinal);

    } catch (erro) {
      // 10. Se houve falha, registrar fora da transação.
      // A atualização só altera operações que ainda estão processando.
      if (operacaoAdquirida) {
        try {
          await sincronizacaoService.marcarFalha(
            usuarioId,
            req.body.operationId?.trim(),
            erro
          );
        } catch (erroAoRegistrarFalha) {
          console.error(
            '[SYNC] Não foi possível registrar a falha:',
            erroAoRegistrarFalha
          );
        }
      }

      next(erro);

    } finally {
      if (session) {
        await session.endSession();
      }
    }
  }
}

module.exports = new SincronizacaoController();
